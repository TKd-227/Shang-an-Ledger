-- ============================================================
-- 上岸账本 · schema v1  (SQLite)
-- 目标：能用 SQL 复现《资源面板》上的每一个数字
--
-- 三条口径（写进注释，面试时就是你的设计说明）：
--   1. 金额一律 INTEGER，单位「分」。禁止 REAL / FLOAT。
--   2. 日期 TEXT 'YYYY-MM-DD'（本地日）；时间戳 TEXT ISO8601。
--   3. 流水不可变：改账 = 新增 correction 行，绝不 UPDATE 金额。
--
-- 一条结构判断：
--   「还款」不建额度表。它由 debts 派生。
--   否则预算表里一个 2848、债务表里一个 2848，迟早对不上。
-- ============================================================

PRAGMA foreign_keys = ON;

-- ------------------------------------------------------------
-- 0. 资金账户
--    role='budget'  → 预算账户（已划拨，专款专用）
--    role='reserve' → 未分配归集（口径B：只有这里算「未分配资产」）
-- ------------------------------------------------------------
CREATE TABLE accounts (
    id                    INTEGER PRIMARY KEY,
    name                  TEXT    NOT NULL UNIQUE,
    role                  TEXT    NOT NULL CHECK (role IN ('budget', 'reserve')),
    kind                  TEXT    NOT NULL DEFAULT 'bank'
                                  CHECK (kind IN ('bank', 'cash', 'wallet', 'credit')),
    opening_balance_cents INTEGER NOT NULL DEFAULT 0,
    is_archived           INTEGER NOT NULL DEFAULT 0 CHECK (is_archived IN (0, 1)),
    note                  TEXT,
    created_at            TEXT    NOT NULL DEFAULT (datetime('now'))
);

-- ------------------------------------------------------------
-- 1. 额度（预算科目）
--    kind='fixed' → 预扣：房租/水电/token，不可挪用
--    kind='flex'  → 私库：餐费/止痛/耐用品，可挪用但各有上限
-- ------------------------------------------------------------
CREATE TABLE envelopes (
    id             INTEGER PRIMARY KEY,
    name           TEXT    NOT NULL UNIQUE,
    kind           TEXT    NOT NULL CHECK (kind IN ('fixed', 'flex')),
    monthly_cents  INTEGER NOT NULL CHECK (monthly_cents >= 0),
    sort_order     INTEGER NOT NULL DEFAULT 0,
    is_active      INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
    note           TEXT
);

-- ------------------------------------------------------------
-- 2. 债务
--    kind='installment' → 分期：用「剩余周期 × 每期还款」算剩余量
--    kind='due'         → 到期类：用「义务总额 − 已还」算剩余量
--    obligation_total_cents 是义务总额（含手续费），不是原始本金
-- ------------------------------------------------------------
CREATE TABLE debts (
    id                     INTEGER PRIMARY KEY,
    name                   TEXT    NOT NULL,
    kind                   TEXT    NOT NULL CHECK (kind IN ('installment', 'due')),
    obligation_total_cents INTEGER NOT NULL DEFAULT 0,
    installment_cents      INTEGER NOT NULL DEFAULT 0,
    periods_total          INTEGER NOT NULL DEFAULT 0,   -- due 类填 0
    baseline_paid_periods  INTEGER NOT NULL DEFAULT 0,   -- 建系统前已还期数
    first_due_on           TEXT,
    due_day                INTEGER CHECK (due_day BETWEEN 1 AND 31),
    grace_day              INTEGER CHECK (grace_day BETWEEN 1 AND 31), -- 银行硬线
    rate_bp                INTEGER NOT NULL DEFAULT 0,   -- 年化基点：550 = 5.5%
    rate_kind              TEXT    NOT NULL DEFAULT 'flat'
                                   CHECK (rate_kind IN ('flat', 'revolving')),
    status                 TEXT    NOT NULL DEFAULT 'active'
                                   CHECK (status IN ('active', 'cleared')),
    note                   TEXT,
    created_at             TEXT    NOT NULL DEFAULT (datetime('now')),
    CHECK (kind <> 'installment' OR (installment_cents > 0 AND periods_total > 0))
);

-- ------------------------------------------------------------
-- 3. 流水（唯一的账）
--    转账/拨款 = 两条腿，共享 pair_id
--    idempotency_key：MCP 重试不许重复记账
-- ------------------------------------------------------------
CREATE TABLE entries (
    id                INTEGER PRIMARY KEY,
    entry_kind        TEXT    NOT NULL CHECK (entry_kind IN
                          ('income', 'expense', 'debt_payment', 'allocation', 'correction')),
    account_id        INTEGER NOT NULL REFERENCES accounts(id),
    envelope_id       INTEGER REFERENCES envelopes(id),
    debt_id           INTEGER REFERENCES debts(id),
    direction         TEXT    NOT NULL CHECK (direction IN ('in', 'out')),
    amount_cents      INTEGER NOT NULL CHECK (amount_cents > 0),
    covered_periods   INTEGER NOT NULL DEFAULT 1
                          CHECK (covered_periods >= 1),  -- 一笔还款覆盖几期（提前结清用）
    occurred_on       TEXT    NOT NULL CHECK (occurred_on GLOB
                          '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
    counterparty      TEXT,
    note              TEXT,
    source            TEXT    NOT NULL DEFAULT 'manual'
                          CHECK (source IN ('manual', 'mcp', 'import', 'system')),
    pair_id           TEXT,
    idempotency_key   TEXT    UNIQUE,
    corrects_entry_id INTEGER REFERENCES entries(id),
    voided_at         TEXT,
    created_at        TEXT    NOT NULL DEFAULT (datetime('now')),

    -- 收入必为 in、支出必为 out；支出必须挂在额度上；还款必须挂债务
    CHECK (entry_kind <> 'income'    OR direction = 'in'),
    CHECK (entry_kind <> 'expense'   OR (direction = 'out' AND envelope_id IS NOT NULL)),
    CHECK (entry_kind <> 'debt_payment' OR (direction = 'out' AND debt_id IS NOT NULL
                                            AND envelope_id IS NULL)),
    CHECK (entry_kind <> 'correction' OR corrects_entry_id IS NOT NULL)
);

CREATE INDEX idx_entries_month    ON entries(substr(occurred_on, 1, 7));
CREATE INDEX idx_entries_account  ON entries(account_id, occurred_on);
CREATE INDEX idx_entries_envelope ON entries(envelope_id, occurred_on);
CREATE INDEX idx_entries_debt     ON entries(debt_id) WHERE debt_id IS NOT NULL;

-- 同一笔债务，一个月只允许还一次（一笔可覆盖多期）
-- idempotency_key 可空，NULL 不受 UNIQUE 约束，所以必须再挡一道
CREATE UNIQUE INDEX ux_debt_payment_per_month
    ON entries(debt_id, substr(occurred_on, 1, 7))
 WHERE entry_kind = 'debt_payment' AND voided_at IS NULL;

-- ============================================================
-- 派生视图：所有「数字」都从这里出，前端不做算术
-- ============================================================

-- 账户余额 = 期初 + Σ进 − Σ出
CREATE VIEW v_account_balance AS
SELECT a.id              AS account_id,
       a.name,
       a.role,
       a.opening_balance_cents
       + COALESCE(SUM(CASE WHEN e.direction = 'in'
                           THEN e.amount_cents ELSE -e.amount_cents END), 0) AS balance_cents
FROM accounts a
LEFT JOIN entries e ON e.account_id = a.id AND e.voided_at IS NULL
GROUP BY a.id;

-- 债务实况：剩余周期 / 剩余债务量 / 漂移 / 当前月供
--
-- 剩余债务量 = 义务总额 − 期初已还基准 − 实付金额
--   （不再用「剩余期数 × 每期还款」反推：那是估算，遇到提前结清、
--     多还少还会把差额算丢。实付多少就抵多少，差额则暴露成 drift）
-- drift > 0：按原月供继续还，最后会多付这么多 → 提示你调整末期
CREATE VIEW v_debt_state AS
SELECT d.id,
       d.name,
       d.kind,
       d.status,
       d.due_day,
       d.grace_day,
       d.rate_bp,
       d.rate_kind,
       d.obligation_total_cents,
       d.installment_cents,
       d.periods_total,
       d.baseline_paid_periods,
       COALESCE(p.paid_periods, 0) AS paid_periods,
       COALESCE(p.paid_cents, 0)   AS paid_cents,
       CASE WHEN d.kind = 'installment'
            THEN MAX(d.periods_total - d.baseline_paid_periods
                     - COALESCE(p.paid_periods, 0), 0)
            ELSE 0 END AS remaining_periods,
       MAX(d.obligation_total_cents
           - d.baseline_paid_periods * d.installment_cents
           - COALESCE(p.paid_cents, 0), 0) AS remaining_obligation_cents,
       CASE WHEN d.kind = 'installment'
            THEN MAX(d.periods_total - d.baseline_paid_periods
                     - COALESCE(p.paid_periods, 0), 0) * d.installment_cents
                 - MAX(d.obligation_total_cents
                       - d.baseline_paid_periods * d.installment_cents
                       - COALESCE(p.paid_cents, 0), 0)
            ELSE 0 END AS drift_cents,
       CASE WHEN d.status = 'active' AND d.kind = 'installment'
             AND d.periods_total - d.baseline_paid_periods
                 - COALESCE(p.paid_periods, 0) > 0
            THEN d.installment_cents
            ELSE 0 END AS monthly_cents
FROM debts d
LEFT JOIN (
    SELECT debt_id,
           SUM(covered_periods) AS paid_periods,
           SUM(amount_cents)    AS paid_cents
    FROM entries
    WHERE entry_kind = 'debt_payment' AND voided_at IS NULL AND debt_id IS NOT NULL
    GROUP BY debt_id
) p ON p.debt_id = d.id;

-- 月预算构成
--   预扣 = 固定额度 + 还款（这两块都不可挪用）
--   私库 = 弹性额度
-- 分开放，是为了让「270607 现金分期结清 → 月供降 682」这个事件
-- 直接在数字上显形，而不是等你去手算
CREATE VIEW v_monthly_budget AS
SELECT
    (SELECT COALESCE(SUM(monthly_cents), 0) FROM envelopes
      WHERE is_active = 1 AND kind = 'fixed')  AS fixed_cents,      -- 550
    (SELECT COALESCE(SUM(monthly_cents), 0) FROM envelopes
      WHERE is_active = 1 AND kind = 'flex')   AS flex_cents,       -- 1665
    (SELECT COALESCE(SUM(monthly_cents), 0) FROM v_debt_state
      WHERE status = 'active')                 AS debt_cents,       -- 2848
    (SELECT COALESCE(SUM(monthly_cents), 0) FROM envelopes
      WHERE is_active = 1 AND kind = 'fixed')
      + (SELECT COALESCE(SUM(monthly_cents), 0) FROM v_debt_state
          WHERE status = 'active')             AS withheld_cents,   -- 3398
    (SELECT COALESCE(SUM(monthly_cents), 0) FROM envelopes
      WHERE is_active = 1 AND kind = 'flex')   AS personal_cents,   -- 1665
    (SELECT COALESCE(SUM(monthly_cents), 0) FROM envelopes
      WHERE is_active = 1)
      + (SELECT COALESCE(SUM(monthly_cents), 0) FROM v_debt_state
          WHERE status = 'active')             AS budget_cents;     -- 5063

-- 额度执行（按月）：额度 / 已用 / 剩余
-- 冲正必须回补额度，否则「账户余额回了、额度没回」，两处账对不上。
-- 口径：out 计正、in 计负、correction 与 expense 同等对待
CREATE VIEW v_envelope_month AS
SELECT env.id           AS envelope_id,
       env.name,
       env.kind,
       env.monthly_cents,
       COALESCE(e.month, '')  AS month,
       COALESCE(e.spent, 0)   AS spent_cents,
       env.monthly_cents - COALESCE(e.spent, 0) AS remaining_cents
FROM envelopes env
LEFT JOIN (
    SELECT envelope_id,
           substr(occurred_on, 1, 7) AS month,
           SUM(CASE WHEN direction = 'out' THEN amount_cents
                    ELSE -amount_cents END) AS spent
    FROM entries
    WHERE voided_at IS NULL
      AND envelope_id IS NOT NULL
      AND entry_kind IN ('expense', 'correction')
    GROUP BY envelope_id, substr(occurred_on, 1, 7)
) e ON e.envelope_id = env.id;

-- 扁平流水（给前端列表用）
CREATE VIEW v_ledger AS
SELECT e.id,
       e.occurred_on,
       substr(e.occurred_on, 1, 7) AS month,
       e.entry_kind,
       e.direction,
       e.amount_cents,
       e.covered_periods,
       a.name   AS account,
       env.name AS envelope,
       d.name   AS debt,
       e.counterparty,
       e.note,
       e.source
FROM entries e
LEFT JOIN accounts  a   ON a.id   = e.account_id
LEFT JOIN envelopes env ON env.id = e.envelope_id
LEFT JOIN debts     d   ON d.id   = e.debt_id
WHERE e.voided_at IS NULL;
