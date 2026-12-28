CREATE TABLE IF NOT EXISTS vending_profit_plans (
    currency varchar(3) NOT NULL CHECK (currency IN ('INR', 'AUD')),
    month varchar(7) NOT NULL CHECK (month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
    settings jsonb NOT NULL CHECK (jsonb_typeof(settings) = 'object'),
    revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
    updated_by text NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (currency, month)
);
