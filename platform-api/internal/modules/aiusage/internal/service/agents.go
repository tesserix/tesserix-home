package service

import (
	"context"

	"github.com/tesserix/tesserix-home/platform-api/internal/modules/aiusage/internal/domain"
)

// AgentsPayload is the agent roster with each agent's usage over the window.
type AgentsPayload struct {
	Window Window            `json:"window"`
	Agents []domain.AgentRow `json:"agents"`
}

func (s *Service) Agents(ctx context.Context, q Query) (AgentsPayload, error) {
	now := s.now().UTC()
	since := q.Window.Since(now)
	rows, err := s.repo.Agents(ctx, since, q.filter())
	if err != nil {
		return AgentsPayload{}, err
	}
	return AgentsPayload{Window: toWindow(q.Window, since, now), Agents: rows}, nil
}
