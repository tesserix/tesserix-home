package handler

import (
	"net/http"

	"github.com/tesserix/tesserix-home/platform-api/internal/modules/supportchat/internal/repository"
)

type uploadRequest struct {
	Filename    string `json:"filename"`
	ContentType string `json:"content_type"`
	SizeBytes   int64  `json:"size_bytes"`
	AgentName   string `json:"agent_name"`
}

func (h *Handler) customerUpload(w http.ResponseWriter, r *http.Request) {
	c, err := h.caller(r)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	var req uploadRequest
	if err := decode(w, r, &req); err != nil {
		h.fail(w, r, err)
		return
	}
	up, err := h.svc.CustomerUpload(r.Context(), c, r.PathValue("id"), req.Filename, req.ContentType, req.SizeBytes)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	h.ok(w, r, http.StatusCreated, up)
}

func (h *Handler) customerAttachment(complete bool) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		c, err := h.caller(r)
		if err != nil {
			h.fail(w, r, err)
			return
		}
		a, err := h.svc.CustomerAttachment(r.Context(), c, r.PathValue("id"), r.PathValue("aid"), complete)
		if err != nil {
			h.fail(w, r, err)
			return
		}
		h.ok(w, r, http.StatusOK, map[string]any{"attachment": a})
	}
}

func (h *Handler) customerDownload(w http.ResponseWriter, r *http.Request) {
	c, err := h.caller(r)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	d, err := h.svc.CustomerDownload(r.Context(), c, r.PathValue("id"), r.PathValue("aid"))
	if err != nil {
		h.fail(w, r, err)
		return
	}
	h.ok(w, r, http.StatusOK, d)
}

func (h *Handler) agentUpload(w http.ResponseWriter, r *http.Request) {
	if !h.allowChat(w, r) {
		return
	}
	var req uploadRequest
	a, ok := h.withAgent(w, r, &req, func() string { return req.AgentName })
	if !ok {
		return
	}
	up, err := h.svc.AgentUpload(r.Context(), r.PathValue("id"), req.Filename, req.ContentType, req.SizeBytes, a)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	h.ok(w, r, http.StatusCreated, up)
}

func (h *Handler) agentAttachment(complete bool) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !h.allowChat(w, r) {
			return
		}
		a := repository.Agent{}
		if complete {
			var req agentRequest
			var ok bool
			if a, ok = h.withAgent(w, r, &req, func() string { return req.AgentName }); !ok {
				return
			}
		} else if ag, err := agentID(r, "agent"); err == nil {
			a = ag
		}
		att, err := h.svc.AgentAttachment(r.Context(), r.PathValue("id"), r.PathValue("aid"), complete, a)
		if err != nil {
			h.fail(w, r, err)
			return
		}
		h.ok(w, r, http.StatusOK, map[string]any{"attachment": att})
	}
}

func (h *Handler) operatorDownload(w http.ResponseWriter, r *http.Request) {
	if !h.allowChat(w, r) {
		return
	}
	d, err := h.svc.OperatorDownload(r.Context(), r.PathValue("id"), r.PathValue("aid"))
	if err != nil {
		h.fail(w, r, err)
		return
	}
	h.ok(w, r, http.StatusOK, d)
}
