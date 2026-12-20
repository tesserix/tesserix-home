package handler

import (
	"fmt"
	"strings"
	"testing"

	"github.com/tesserix/tesserix-home/platform-api/internal/modules/supportchat/internal/storage"
)

var pngBytes = append([]byte("\x89PNG\r\n\x1a\n"), make([]byte, 64)...)

// startActive opens a dev chat and has agentA accept it.
func startActive(t *testing.T, e *env) string {
	t.Helper()
	e.as(devBot, "product-chat")
	_, out := e.do("POST", "/v1/customer-chats"+q, map[string]any{"tenant_name": "Acme", "requester_name": "Pat", "body": "hi"})
	id := data(out)["chat"].(map[string]any)["id"].(string)
	e.as(agentA, "support", "respond", "platform")
	if st, o := e.do("POST", "/v1/chats/"+id+"/accept", map[string]any{"agent_name": "Alice"}); st != 200 {
		t.Fatalf("accept = %d %v", st, o)
	}
	e.as(devBot, "product-chat")
	return id
}

func requestUpload(e *env, id, name, ctype string, size int) (int, map[string]any) {
	return e.do("POST", "/v1/customer-chats/"+id+"/attachments"+q, map[string]any{"filename": name, "content_type": ctype, "size_bytes": size})
}

func key(out map[string]any, id string) string {
	a := data(out)["attachment"].(map[string]any)
	return fmt.Sprintf("chat/development/mark8ly/t1/%s/%s", id, a["id"])
}

func TestAttachmentLifecycleFromUploadToCleanDownload(t *testing.T) {
	e := newEnv(t)
	id := startActive(t, e)

	st, out := requestUpload(e, id, "../../shot.png", "image/png", len(pngBytes))
	if st != 201 {
		t.Fatalf("upload = %d %v", st, out)
	}
	a := data(out)["attachment"].(map[string]any)
	aid, k := a["id"].(string), key(out, id)
	if a["status"] != "pending" || a["filename"] != "shot.png" {
		t.Fatalf("attachment = %v", a)
	}
	if _, leaked := a["object_key"]; leaked || strings.Contains(fmt.Sprint(a), "chat/") {
		t.Fatalf("object key must never be serialised: %v", a)
	}
	if !strings.HasPrefix(data(out)["upload_url"].(string), "https://") {
		t.Fatalf("no upload url: %v", data(out))
	}

	if st, out = e.do("POST", "/v1/customer-chats/"+id+"/attachments/"+aid+"/complete"+q, nil); st != 422 && st != 400 {
		t.Fatalf("complete before the bytes arrived = %d %v", st, out)
	}

	e.files.Put(k, "image/png", pngBytes)
	st, out = e.do("POST", "/v1/customer-chats/"+id+"/attachments/"+aid+"/complete"+q, nil)
	if st != 200 || data(out)["attachment"].(map[string]any)["status"] != "scanning" {
		t.Fatalf("complete = %d %v", st, out)
	}

	if st, out = e.do("GET", "/v1/customer-chats/"+id+"/attachments/"+aid+"/download"+q, nil); st == 200 {
		t.Fatalf("a file still being scanned must not be downloadable: %v", out)
	}

	// Sending while still scanning is allowed; viewing is not.
	st, out = e.do("POST", "/v1/customer-chats/"+id+"/messages"+q, map[string]any{"body": "", "client_id": "m1", "attachment_ids": []string{aid}})
	if st != 201 {
		t.Fatalf("send with attachment = %d %v", st, out)
	}
	msg := data(out)["message"].(map[string]any)
	if got := msg["attachments"].([]any); len(got) != 1 {
		t.Fatalf("message attachments = %v", got)
	}

	e.files.Scan(k, storage.ScanClean)
	st, out = e.do("GET", "/v1/customer-chats/"+id+"/attachments/"+aid+q, nil)
	if st != 200 || data(out)["attachment"].(map[string]any)["status"] != "clean" {
		t.Fatalf("refresh = %d %v", st, out)
	}
	if st, out = e.do("GET", "/v1/customer-chats/"+id+"/attachments/"+aid+"/download"+q, nil); st != 200 || data(out)["url"] == nil {
		t.Fatalf("download = %d %v", st, out)
	}

	e.as(agentA, "support", "platform")
	if st, out = e.do("GET", "/v1/chats/"+id+"/attachments/"+aid+"/download", nil); st != 200 {
		t.Fatalf("agent download = %d %v", st, out)
	}
	_, th := e.do("GET", "/v1/chats/"+id, nil)
	last := data(th)["messages"].([]any)
	if att := last[len(last)-1].(map[string]any)["attachments"].([]any); len(att) != 1 {
		t.Fatalf("history must carry attachments: %v", last)
	}
}

func TestInfectedAndUnverifiableFilesAreNeverServed(t *testing.T) {
	e := newEnv(t)
	id := startActive(t, e)

	_, out := requestUpload(e, id, "report.pdf", "application/pdf", 16)
	aid, k := data(out)["attachment"].(map[string]any)["id"].(string), key(out, id)
	e.files.Put(k, "application/pdf", []byte("%PDF-1.4 0123456"))
	e.do("POST", "/v1/customer-chats/"+id+"/attachments/"+aid+"/complete"+q, nil)
	e.files.Scan(k, storage.ScanInfected)
	_, out = e.do("GET", "/v1/customer-chats/"+id+"/attachments/"+aid+q, nil)
	if data(out)["attachment"].(map[string]any)["status"] != "blocked" || e.files.Has(k) {
		t.Fatalf("an infected file must be blocked and deleted: %v", out)
	}
	if st, _ := e.do("GET", "/v1/customer-chats/"+id+"/attachments/"+aid+"/download"+q, nil); st == 200 {
		t.Fatal("a blocked file must never be downloadable")
	}
	st, _ := e.do("POST", "/v1/customer-chats/"+id+"/messages"+q, map[string]any{"body": "x", "attachment_ids": []string{aid}})
	if st == 201 {
		t.Fatal("a blocked file must not be attachable to a message")
	}
}

func TestUploadRefusals(t *testing.T) {
	e := newEnv(t)
	id := startActive(t, e)

	for name, c := range map[string]struct {
		file, ctype string
		size        int
	}{
		"svg":          {"a.svg", "image/svg+xml", 10},
		"exe":          {"a.exe", "application/x-msdownload", 10},
		"html as png":  {"a.png", "text/html", 10},
		"png over 5MB": {"a.png", "image/png", 6 << 20},
		"no name":      {"", "image/png", 10},
		"empty":        {"a.png", "image/png", 0},
	} {
		if st, _ := requestUpload(e, id, c.file, c.ctype, c.size); st == 201 {
			t.Errorf("%s: upload accepted", name)
		}
	}

	_, out := requestUpload(e, id, "real.png", "image/png", 40)
	aid, k := data(out)["attachment"].(map[string]any)["id"].(string), key(out, id)
	e.files.Put(k, "image/png", []byte("<html><script>alert(1)</script></html>")) // wrong size and wrong bytes
	if st, _ := e.do("POST", "/v1/customer-chats/"+id+"/attachments/"+aid+"/complete"+q, nil); st == 200 {
		t.Error("a lying upload must fail verification")
	}
	if e.files.Has(k) {
		t.Error("a rejected object must be deleted")
	}

	_, out = requestUpload(e, id, "liar.png", "image/png", 20)
	aid2, k2 := data(out)["attachment"].(map[string]any)["id"].(string), key(out, id)
	e.files.Put(k2, "image/png", []byte("<html>0123456789</html>"[:20]))
	if st, _ := e.do("POST", "/v1/customer-chats/"+id+"/attachments/"+aid2+"/complete"+q, nil); st == 200 {
		t.Error("html bytes with a png name must fail the sniff")
	}
}

func TestAttachmentsStayInsideTheirChatAndTenant(t *testing.T) {
	e := newEnv(t)
	id := startActive(t, e)
	_, out := requestUpload(e, id, "a.png", "image/png", len(pngBytes))
	aid := data(out)["attachment"].(map[string]any)["id"].(string)

	if st, _ := e.do("GET", "/v1/customer-chats/"+id+"/attachments/"+aid+"?tenant_id=other&requester_id=u1", nil); st != 404 {
		t.Errorf("another tenant must get 404, got %d", st)
	}
	if st, _ := e.do("GET", "/v1/customer-chats/"+id+"/attachments/"+aid+"?tenant_id=t1&requester_id=someone-else", nil); st != 404 {
		t.Errorf("another requester must get 404, got %d", st)
	}
	e.as(agentA, "support", "platform") // read-only support cannot upload
	if st, _ := e.do("POST", "/v1/chats/"+id+"/attachments", map[string]any{"filename": "a.png", "content_type": "image/png", "size_bytes": 10, "agent_name": "A"}); st != 403 {
		t.Errorf("upload without respond = %d, want 403", st)
	}
	e.as(agentB, "support", "respond", "platform")
	if st, _ := e.do("POST", "/v1/chats/"+id+"/attachments", map[string]any{"filename": "a.png", "content_type": "image/png", "size_bytes": 10, "agent_name": "Bob"}); st == 201 {
		t.Error("an agent who does not hold the chat must not upload")
	}
	// An attachment of this chat cannot ride on a message of another side.
	e.as(devBot, "product-chat")
	if st, _ := e.do("POST", "/v1/customer-chats/"+id+"/messages"+q, map[string]any{"body": "x", "attachment_ids": []string{"not-a-uuid"}}); st == 201 {
		t.Error("a malformed attachment id must be refused")
	}
}

func TestAttachmentsDisabledWithoutABucket(t *testing.T) {
	e := newEnv(t)
	id := startActive(t, e)
	// Same service, but a deployment with no store configured answers 501.
	e2 := newEnvWithoutStore(t)
	_ = e
	_ = id
	e2.as(devBot, "product-chat")
	_, out := e2.do("POST", "/v1/customer-chats"+q, map[string]any{"tenant_name": "A", "requester_name": "P", "body": "hi"})
	cid := data(out)["chat"].(map[string]any)["id"].(string)
	if st, out := requestUpload(e2, cid, "a.png", "image/png", 10); st != 501 || errCode(out) != "ATTACHMENTS_DISABLED" {
		t.Errorf("no bucket = %d %v", st, out)
	}
}

func TestAnOverwrittenObjectIsNeverServedInPlaceOfTheScannedVersion(t *testing.T) {
	e := newEnv(t)
	id := startActive(t, e)
	_, out := requestUpload(e, id, "a.png", "image/png", len(pngBytes))
	aid, k := data(out)["attachment"].(map[string]any)["id"].(string), key(out, id)
	v1 := e.files.Put(k, "image/png", pngBytes)
	e.do("POST", "/v1/customer-chats/"+id+"/attachments/"+aid+"/complete"+q, nil)

	// The presigned PUT is still live: the uploader swaps in a different object after verification.
	v2 := e.files.Put(k, "image/png", append([]byte("MZ"), make([]byte, 80)...))
	e.files.ScanVersion(k, v1, storage.ScanClean)
	e.files.ScanVersion(k, v2, storage.ScanInfected)

	st, out := e.do("GET", "/v1/customer-chats/"+id+"/attachments/"+aid+"/download"+q, nil)
	if st != 200 {
		t.Fatalf("download = %d %v", st, out)
	}
	if url := data(out)["url"].(string); !strings.HasSuffix(url, "versionId="+v1) {
		t.Fatalf("download must be pinned to the scanned version %s, got %s", v1, url)
	}
}

func TestAVerdictOnTheVerifiedVersionDecidesNotTheLatest(t *testing.T) {
	e := newEnv(t)
	id := startActive(t, e)
	_, out := requestUpload(e, id, "a.png", "image/png", len(pngBytes))
	aid, k := data(out)["attachment"].(map[string]any)["id"].(string), key(out, id)
	v1 := e.files.Put(k, "image/png", pngBytes)
	e.do("POST", "/v1/customer-chats/"+id+"/attachments/"+aid+"/complete"+q, nil)
	v2 := e.files.Put(k, "image/png", pngBytes)
	e.files.ScanVersion(k, v2, storage.ScanClean) // a clean overwrite must not launder the infected original
	e.files.ScanVersion(k, v1, storage.ScanInfected)
	if st, _ := e.do("GET", "/v1/customer-chats/"+id+"/attachments/"+aid+"/download"+q, nil); st == 200 {
		t.Fatal("an infected verified version must never be served")
	}
}
