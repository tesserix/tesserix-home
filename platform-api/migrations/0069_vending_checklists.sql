CREATE TABLE IF NOT EXISTS vending_checklists (
    id uuid PRIMARY KEY,
    customer varchar(100) NOT NULL CHECK (btrim(customer) <> ''),
    site varchar(140) NOT NULL CHECK (btrim(site) <> ''),
    items jsonb NOT NULL CHECK (jsonb_typeof(items) = 'object'),
    revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
    updated_by text NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS vending_customer_site
    ON vending_checklists (lower(customer), lower(site));

CREATE TABLE IF NOT EXISTS vending_code_requests (
    operator_id smallint PRIMARY KEY,
    requested_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS vending_surveys (
    id uuid PRIMARY KEY,
    survey text NOT NULL CHECK (survey IN ('vending-business', 'vending-customers')),
    site varchar(140) NOT NULL,
    answers jsonb NOT NULL CHECK (jsonb_typeof(answers) = 'object'),
    recorded_by text NOT NULL,
    recorded_at timestamptz NOT NULL DEFAULT now()
);
