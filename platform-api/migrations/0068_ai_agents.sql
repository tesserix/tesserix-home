-- Snapshot of the agent registry, refreshed by the AI usage collector.
CREATE TABLE ai_agents (
  product       text NOT NULL,
  name          text NOT NULL,
  id            text NOT NULL,
  version       text NOT NULL,
  title         text NOT NULL,
  model         text NOT NULL,
  release_state text NOT NULL,
  updated_at    timestamptz NOT NULL,
  PRIMARY KEY (product, name)
);
