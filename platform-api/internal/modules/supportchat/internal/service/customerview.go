package service

import (
	"encoding/json"

	"github.com/tesserix/tesserix-home/platform-api/internal/modules/supportchat/internal/domain"
)

// Merchants must not receive an operator's login subject: the chat keeps the agent's display name only.

func customerChat(c domain.Chat) domain.Chat {
	c.AssigneeID = ""
	return c
}

func customerMessage(m domain.Message) domain.Message {
	if m.AuthorType != domain.AuthorCustomer {
		m.AuthorID = ""
	}
	return m
}

func customerMessages(in []domain.Message) []domain.Message {
	for i := range in {
		in[i] = customerMessage(in[i])
	}
	return in
}

// customerEvents strips operator identifiers from event payloads; an unreadable payload is dropped to {}.
func customerEvents(in []domain.Event) []domain.Event {
	for i := range in {
		var p map[string]json.RawMessage
		if json.Unmarshal(in[i].Payload, &p) != nil {
			in[i].Payload = json.RawMessage(`{}`)
			continue
		}
		if raw, ok := p["chat"]; ok {
			var c domain.Chat
			if json.Unmarshal(raw, &c) == nil {
				b, _ := json.Marshal(customerChat(c))
				p["chat"] = b
			}
		}
		if raw, ok := p["message"]; ok {
			var m domain.Message
			if json.Unmarshal(raw, &m) == nil {
				b, _ := json.Marshal(customerMessage(m))
				p["message"] = b
			}
		}
		b, _ := json.Marshal(p)
		in[i].Payload = b
	}
	return in
}
