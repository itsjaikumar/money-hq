-- Stage 1: spends.
-- Single-user app, but every row still carries user_id and row-level security checks it,
-- so the public (anon) key can never read anything and only the signed-in owner sees data.

-- ---------------------------------------------------------------------------
-- Categories
-- ---------------------------------------------------------------------------
create table public.categories (
    id          bigint generated always as identity primary key,
    user_id     uuid not null default auth.uid() references auth.users (id) on delete cascade,
    name        text not null,
    emoji       text,
    kind        text not null default 'expense' check (kind in ('expense', 'income', 'transfer')),
    sort_order  int  not null default 0,
    unique (user_id, name)
);

-- ---------------------------------------------------------------------------
-- Raw inbox: every bank SMS or email exactly as received, kept so parsing can be
-- improved and re-run later. Written by server functions with the service key.
-- ---------------------------------------------------------------------------
create table public.raw_messages (
    id           bigint generated always as identity primary key,
    user_id      uuid not null references auth.users (id) on delete cascade,
    source       text not null check (source in ('sms', 'email')),
    sender       text,
    body         text not null,
    received_at  timestamptz not null default now(),
    -- sha256 of sender + body: the iPhone Shortcut may retry, and duplicates must not double-count
    body_hash    text not null,
    status       text not null default 'new' check (status in ('new', 'parsed', 'ignored', 'failed')),
    parse_note   text,
    created_at   timestamptz not null default now(),
    unique (user_id, body_hash)
);

-- ---------------------------------------------------------------------------
-- Transactions
-- ---------------------------------------------------------------------------
create table public.transactions (
    id              bigint generated always as identity primary key,
    user_id         uuid not null default auth.uid() references auth.users (id) on delete cascade,
    occurred_at     timestamptz not null,
    amount          numeric(14, 2) not null check (amount > 0),
    direction       text not null check (direction in ('debit', 'credit')),
    currency        char(3) not null default 'INR',
    merchant        text,
    category_id     bigint references public.categories (id) on delete set null,
    -- last digits only, e.g. 'HDFC ··1234'; never store full account or card numbers
    account         text,
    method          text check (method in ('upi', 'card', 'netbanking', 'atm', 'cash', 'other')),
    source          text not null check (source in ('sms', 'email', 'manual')),
    raw_message_id  bigint references public.raw_messages (id) on delete set null,
    note            text,
    -- true for things that aren't really spending, e.g. moving money between my own accounts
    excluded        boolean not null default false,
    created_at      timestamptz not null default now()
);

create index transactions_user_time_idx on public.transactions (user_id, occurred_at desc);
create index transactions_category_idx  on public.transactions (category_id);
create index transactions_raw_idx       on public.transactions (raw_message_id);

-- ---------------------------------------------------------------------------
-- Merchant rules: learned when I re-categorise a merchant ("Swiggy is always Food").
-- ---------------------------------------------------------------------------
create table public.merchant_rules (
    id           bigint generated always as identity primary key,
    user_id      uuid not null default auth.uid() references auth.users (id) on delete cascade,
    -- case-insensitive substring matched against the merchant name
    pattern      text not null,
    category_id  bigint not null references public.categories (id) on delete cascade,
    created_at   timestamptz not null default now(),
    unique (user_id, pattern)
);

create index merchant_rules_category_idx on public.merchant_rules (category_id);

-- ---------------------------------------------------------------------------
-- Row-level security: owner only, on every table.
-- ---------------------------------------------------------------------------
alter table public.categories      enable row level security;
alter table public.raw_messages    enable row level security;
alter table public.transactions    enable row level security;
alter table public.merchant_rules  enable row level security;

create policy "owner only" on public.categories
    for all to authenticated
    using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

create policy "owner only" on public.raw_messages
    for all to authenticated
    using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

create policy "owner only" on public.transactions
    for all to authenticated
    using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

create policy "owner only" on public.merchant_rules
    for all to authenticated
    using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

-- ---------------------------------------------------------------------------
-- Monthly totals per category, in Indian time. security_invoker keeps RLS in force.
-- ---------------------------------------------------------------------------
create view public.monthly_category_totals with (security_invoker = true) as
select
    t.user_id,
    date_trunc('month', t.occurred_at at time zone 'Asia/Kolkata')::date as month,
    t.category_id,
    c.name   as category,
    c.emoji,
    t.direction,
    t.currency,
    count(*)       as transaction_count,
    sum(t.amount)  as total
from public.transactions t
left join public.categories c on c.id = t.category_id
where not t.excluded
group by t.user_id, month, t.category_id, c.name, c.emoji, t.direction, t.currency;

-- ---------------------------------------------------------------------------
-- Default categories for the owner, created when the account signs up.
-- ---------------------------------------------------------------------------
create function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
    insert into public.categories (user_id, name, emoji, kind, sort_order) values
        (new.id, 'Food & dining',     '🍽️', 'expense',  10),
        (new.id, 'Groceries',         '🛒', 'expense',  20),
        (new.id, 'Transport',         '🚕', 'expense',  30),
        (new.id, 'Shopping',          '🛍️', 'expense',  40),
        (new.id, 'Bills & utilities', '💡', 'expense',  50),
        (new.id, 'Subscriptions',     '🔁', 'expense',  60),
        (new.id, 'Rent & home',       '🏠', 'expense',  70),
        (new.id, 'Health',            '💊', 'expense',  80),
        (new.id, 'Entertainment',     '🎬', 'expense',  90),
        (new.id, 'Travel',            '✈️', 'expense', 100),
        (new.id, 'Family & gifts',    '🎁', 'expense', 110),
        (new.id, 'Cash withdrawal',   '🏧', 'expense', 120),
        (new.id, 'Investments',       '📈', 'transfer', 130),
        (new.id, 'Transfers',         '🔄', 'transfer', 140),
        (new.id, 'Salary & income',   '💰', 'income',  150),
        (new.id, 'Refunds',           '↩️', 'income',  160),
        (new.id, 'Other',             '📦', 'expense', 999);
    return new;
end;
$$;

create trigger on_auth_user_created
    after insert on auth.users
    for each row execute function public.handle_new_user();
