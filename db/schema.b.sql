-- ============================================================
-- schema.b.sql —— 资产 / 债务 / 预算 三层模型（v2 草案）
--
-- 与 schema.sql 的关系：**不是替代品，是一条平行的路。**
-- 现在不要接进 server.ts —— 主线还在跑 v1。
-- 这份文件的价值是：把「资产层」补进来，并验证三件事能不能同时成立。
--
-- 三条设计判断（和直白写法的分歧都在这里）：
--
--   ① 分类做成属性，不是表
--      自用/实物/金融/流动 混了三个正交维度：
--        用途  purpose   : self_use / rented / idle
--        形态  kind      : cash / investment / physical / receivable
--        流动性 liquidity: liquid / illiquid
--      做成四张并列表就必须回答「出租的车放哪」，而属性化之后
--      「自住房变出租房」只是改一个字段，不是搬一行。
--
--   ② 预扣是「用途标签」，不是第二个账户
--      钱始终躺在真实资源（银行）里。再开一个「预扣账户」装同样的钱，
--      资产会被算两遍。所以 earmarks 必须靠 resource_id 指回真钱，
--      自己不持有余额。
--
--   ③ 折旧是一类流水，不是资产表上的一个字段
--      「这台设备现在值多少」不是存出来的，是算出来的：
--      期初 − 历年重估（entry_kind='revaluation'）。
--      存一个 current_value 字段，迟早和流水对不上。
--
-- 一条口径约定（和 v1 一致，别改）：
--   金额一律 INTEGER，单位「分」。日期 TEXT 'YYYY-MM-DD'。
-- ============================================================

PRAGMA foreign_keys = ON;

-- ------------------------------------------------------------
-- 1. 资源（资产层的唯一入口）
--    kind      说的是「它怎么变现」
--    subtype   说的是「它叫什么」——房/车/设备/生产资料/基金/保险
--    枚举放行为，文本放名词。否则你每买一类新东西就要改 CHECK 约束。
-- ------------------------------------------------------------
CREATE TABLE resources (
    id                     INTEGER PRIMARY KEY,
    name                   TEXT    NOT NULL UNIQUE,
    kind                   TEXT    NOT NULL
        CHECK (kind IN ('cash', 'investment', 'physical', 'receivable')),
    subtype                TEXT,
    purpose                TEXT    NOT NULL DEFAULT 'na'
        CHECK (purpose IN ('self_use', 'rented', 'idle', 'na')),
    liquidity              TEXT    NOT NULL
        CHECK (liquidity IN ('liquid', 'illiquid')),
    opening_balance_cents  INTEGER NOT NULL DEFAULT 0,
    cost_cents             INTEGER,          -- 取得成本（实物类必填）
    acquired_on            TEXT,
    annual_depreciation_bp INTEGER NOT NULL DEFAULT 0,  -- 年折旧基点：500 = 5%
    is_active              INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
    note                   TEXT,
    created_at             TEXT    NOT NULL DEFAULT (datetime('now')),
    -- 实物资产必须交代清楚「多少钱买的、哪天买的」，否则折旧无从算起
    CHECK (kind <> 'physical' OR (cost_cents IS NOT NULL AND acquired_on IS NOT NULL))
);

-- ------------------------------------------------------------
-- 2. 债务
--    obligation_total_cents 仍是「义务总额（含手续费）」，不是本金
--    linked_resource_id 让「房贷 ↔ 那套房」有关系，否则净资产对、关系丢失
-- ------------------------------------------------------------
CREATE TABLE debts (
    id                     INTEGER PRIMARY KEY,
    name                   TEXT    NOT NULL,
    kind                   TEXT    NOT NULL CHECK (kind IN ('installment', 'due')),
    creditor               TEXT,
    obligation_total_cents INTEGER NOT NULL DEFAULT 0,
    installment_cents      INTEGER NOT NULL DEFAULT 0,
    periods_total          INTEGER NOT NULL DEFAULT 0,
    baseline_paid_periods  INTEGER NOT NULL DEFAULT 0,
    first_due_on           TEXT,
    due_day                INTEGER CHECK (due_day BETWEEN 1 AND 31),
    grace_day              INTEGER CHECK (grace_day BETWEEN 1 AND 31),
    rate_bp                INTEGER NOT NULL DEFAULT 0,
    rate_kind              TEXT    NOT NULL DEFAULT 'flat'
        CHECK (rate_kind IN ('flat', 'revolving')),
    status                 TEXT    NOT NULL DEFAULT 'active'
        CHECK (status IN ('active', 'cleared')),
    linked_resource_id     INTEGER REFERENCES resources(id),
    note                   TEXT,
    created_at             TEXT    NOT NULL DEFAULT (datetime('now')),
    CHECK (kind <> 'installment' OR (installment_cents > 0 AND periods_total > 0))
);

-- ------------------------------------------------------------
-- 3. 预算周期
--    「按月还是按周」不该是一个只能二选一的决定，让它成为数据。
--    period_type='custom' 时，start_on / end_on 说了算。
-- ------------------------------------------------------------
CREATE TABLE budget_periods (
    id               INTEGER PRIMARY KEY,
    label            TEXT    NOT NULL UNIQUE,          -- '2026-11'
    period_type      TEXT    NOT NULL DEFAULT 'month'
        CHECK (period_type IN ('month', 'quarter', 'year', 'custom')),
    start_on         TEXT    NOT NULL
        CHECK (start_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
    end_on           TEXT    NOT NULL
        CHECK (end_on   GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
    allocation_cents INTEGER NOT NULL DEFAULT 0,      -- 本期实际收到的拨款
    allocated_on     TEXT,
    resource_id      INTEGER REFERENCES resources(id), -- 拨到哪个资源
    status           TEXT    NOT NULL DEFAULT 'open'
        CHECK (status IN ('open', 'closed')),
    note             TEXT,
    CHECK (end_on >= start_on)
);

-- ------------------------------------------------------------
-- 4. 预扣（额度 / 罐子）
--    kind='consume' 钱花掉了        （车位费 / 油费 / 房租 / 消费险）
--    kind='convert' 钱换了形态      （储蓄险 / 定投 / 归还债务）
--    kind='flex'    可挪的弹性额度  （餐费 / 止痛 / 耐用品）
--
--    注意这里没有「还款」这一项的手工余额：
--    「本周期应还款」是一条 convert 罐，destination 指向 debt，
--    金额应与 v_debt_state.monthly_cents 对得上——这条一致性由视图校验。
-- ------------------------------------------------------------
CREATE TABLE earmarks (
    id                     INTEGER PRIMARY KEY,
    period_id              INTEGER NOT NULL REFERENCES budget_periods(id),
    name                   TEXT    NOT NULL,
    kind                   TEXT    NOT NULL CHECK (kind IN ('consume', 'convert', 'flex')),
    amount_cents           INTEGER NOT NULL CHECK (amount_cents >= 0),
    carryover_cents        INTEGER NOT NULL DEFAULT 0,   -- 上期透支带过来（可为负）
    destination            TEXT    NOT NULL DEFAULT 'none'
        CHECK (destination IN ('none', 'resource', 'debt')),
    destination_resource_id INTEGER REFERENCES resources(id),
    destination_debt_id    INTEGER REFERENCES debts(id),
    sort_order             INTEGER NOT NULL DEFAULT 0,
    is_active              INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
    note                   TEXT,
    UNIQUE (period_id, name),
    CHECK (destination <> 'resource' OR destination_resource_id IS NOT NULL),
    CHECK (destination <> 'debt'     OR destination_debt_id IS NOT NULL)
);

-- ------------------------------------------------------------
-- 5. 流水
--    expense    钱离开资产负债表（记成支出，影响「月支出」）
--    conversion 只是换形态（现金→基金/保险），不影响净资产
--    transfer   资源之间平移（建行→工行）
--    revaluation 重估/折旧（实物类，source='system'）
--    earmark_id 可空：计划外支出必须能记，否则用户会乱塞
--                                   （漏记比错记更难查）
-- ------------------------------------------------------------
CREATE TABLE entries (
    id                INTEGER PRIMARY KEY,
    entry_kind        TEXT    NOT NULL CHECK (entry_kind IN
        ('income', 'expense', 'transfer', 'conversion', 'debt_payment',
         'revaluation', 'correction')),
    resource_id       INTEGER NOT NULL REFERENCES resources(id),
    direction         TEXT    NOT NULL CHECK (direction IN ('in', 'out')),
    amount_cents      INTEGER NOT NULL CHECK (amount_cents > 0),
    covered_periods   INTEGER NOT NULL DEFAULT 1 CHECK (covered_periods >= 1),
    occurred_on       TEXT    NOT NULL
        CHECK (occurred_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
    period_id         INTEGER REFERENCES budget_periods(id),
    earmark_id        INTEGER REFERENCES earmarks(id),
    debt_id           INTEGER REFERENCES debts(id),
    counterparty      TEXT,
    note              TEXT,
    source            TEXT    NOT NULL DEFAULT 'manual'
        CHECK (source IN ('manual', 'mcp', 'import', 'system')),
    pair_id           TEXT,                      -- 双腿流水（转账/转换）共用
    idempotency_key   TEXT    UNIQUE,
    corrects_entry_id INTEGER REFERENCES entries(id),
    voided_at         TEXT,
    created_at        TEXT    NOT NULL DEFAULT (datetime('now')),
    CHECK (entry_kind <> 'income'  OR direction = 'in'),
    CHECK (entry_kind <> 'expense' OR direction = 'out'),
    CHECK (entry_kind <> 'debt_payment'
           OR (direction = 'out' AND debt_id IS NOT NULL)),
    CHECK (entry_kind <> 'correction' OR corrects_entry_id IS NOT NULL)
);

CREATE INDEX idx_entries_resource  ON entries(resource_id, occurred_on);
CREATE INDEX idx_entries_period    ON entries(period_id);
CREATE INDEX idx_entries_earmark   ON entries(earmark_id) WHERE earmark_id IS NOT NULL;
CREATE INDEX idx_entries_debt      ON entries(debt_id)    WHERE debt_id    IS NOT NULL;

-- 同一笔债务，一个周期只能还一次（一笔可覆盖多期）
CREATE UNIQUE INDEX ux_debt_payment_per_period
    ON entries(debt_id, period_id)
 WHERE entry_kind = 'debt_payment' AND voided_at IS NULL AND period_id IS NOT NULL;

-- ============================================================
-- 视图：所有「数字」只从这里出
-- ============================================================

-- 资源现值 = 期初 + Σ进 − Σ出（折旧已作为 revaluation 流水计入）
CREATE VIEW v_resource_balance AS
SELECT r.id AS resource_id, r.name, r.kind, r.subtype, r.purpose, r.liquidity,
       r.opening_balance_cents
         + COALESCE(SUM(CASE WHEN e.direction = 'in'
                             THEN e.amount_cents ELSE -e.amount_cents END), 0)
           AS balance_cents
FROM resources r
LEFT JOIN entries e ON e.resource_id = r.id AND e.voided_at IS NULL
GROUP BY r.id;

-- 债务实况：剩余周期 / 剩余义务 / 漂移
-- 剩余义务 = 义务总额 − 期初已还 − 实付（不用「期数 × 月供」估算）
CREATE VIEW v_debt_state AS
SELECT d.id, d.name, d.kind, d.status, d.due_day, d.grace_day, d.rate_bp, d.rate_kind,
       d.obligation_total_cents, d.installment_cents, d.periods_total,
       d.baseline_paid_periods, d.linked_resource_id,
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
            THEN d.installment_cents ELSE 0 END AS monthly_cents
FROM debts d
LEFT JOIN (
    SELECT debt_id,
           SUM(covered_periods) AS paid_periods,
           SUM(amount_cents)    AS paid_cents
    FROM entries
    WHERE entry_kind = 'debt_payment' AND voided_at IS NULL AND debt_id IS NOT NULL
    GROUP BY debt_id
) p ON p.debt_id = d.id;

-- 每个罐子的额度 / 已用 / 剩余（冲正回补：out 计正、in 计负）
CREATE VIEW v_earmark_status AS
SELECT em.id AS earmark_id, em.period_id, bp.label AS period,
       em.name, em.kind, em.destination,
       em.destination_resource_id, em.destination_debt_id,
       em.amount_cents + em.carryover_cents AS budget_cents,
       COALESCE(s.spent_cents, 0) AS spent_cents,
       em.amount_cents + em.carryover_cents - COALESCE(s.spent_cents, 0)
         AS remaining_cents
FROM earmarks em
JOIN budget_periods bp ON bp.id = em.period_id
LEFT JOIN (
    SELECT earmark_id,
           SUM(CASE WHEN direction = 'out' THEN amount_cents
                    ELSE -amount_cents END) AS spent_cents
    FROM entries
    WHERE earmark_id IS NOT NULL AND voided_at IS NULL
    GROUP BY earmark_id
) s ON s.earmark_id = em.id;

-- 每期预算构成：预扣三块 + 拨款差额
CREATE VIEW v_period_budget AS
SELECT bp.id AS period_id, bp.label, bp.start_on, bp.end_on, bp.status,
       bp.allocation_cents,
       COALESCE(SUM(CASE WHEN em.kind = 'consume' THEN em.amount_cents END), 0) AS consume_cents,
       COALESCE(SUM(CASE WHEN em.kind = 'convert' THEN em.amount_cents END), 0) AS convert_cents,
       COALESCE(SUM(CASE WHEN em.kind = 'flex'    THEN em.amount_cents END), 0) AS flex_cents,
       COALESCE(SUM(em.amount_cents), 0) AS earmarked_cents,
       bp.allocation_cents - COALESCE(SUM(em.amount_cents), 0) AS unallocated_cents
FROM budget_periods bp
LEFT JOIN earmarks em ON em.period_id = bp.id AND em.is_active = 1
GROUP BY bp.id;

-- 一致性检查：本周期「还款罐」合计 应等于 活跃债务的月供合计
-- 对不上就是有一边忘了改（这是最容易漂的一处）
CREATE VIEW v_debt_earmark_check AS
SELECT bp.id AS period_id, bp.label,
       COALESCE(SUM(em.amount_cents), 0) AS earmarked_repay_cents,
       (SELECT COALESCE(SUM(monthly_cents), 0) FROM v_debt_state WHERE status = 'active')
         AS debt_monthly_cents
FROM budget_periods bp
LEFT JOIN earmarks em
       ON em.period_id = bp.id AND em.destination = 'debt' AND em.is_active = 1
GROUP BY bp.id;

-- 净资产（含自用/实物，会折旧）
CREATE VIEW v_networth AS
SELECT
    (SELECT COALESCE(SUM(balance_cents), 0) FROM v_resource_balance) AS assets_cents,
    (SELECT COALESCE(SUM(remaining_obligation_cents), 0)
       FROM v_debt_state WHERE status = 'active')                     AS debts_cents,
    (SELECT COALESCE(SUM(balance_cents), 0) FROM v_resource_balance)
      - (SELECT COALESCE(SUM(remaining_obligation_cents), 0)
           FROM v_debt_state WHERE status = 'active')                 AS net_cents;

-- 可动用现金 = 流动资产 − 尚未花完的 earmark
-- 这是「净资产幻觉」的解药：房子算进净资产，但不进这里
CREATE VIEW v_free_cash AS
SELECT
    (SELECT COALESCE(SUM(balance_cents), 0) FROM v_resource_balance
      WHERE liquidity = 'liquid')                                      AS liquid_cents,
    (SELECT COALESCE(SUM(remaining_cents), 0) FROM v_earmark_status
      WHERE remaining_cents > 0)                                       AS committed_cents,
    (SELECT COALESCE(SUM(balance_cents), 0) FROM v_resource_balance
      WHERE liquidity = 'liquid')
      - (SELECT COALESCE(SUM(remaining_cents), 0) FROM v_earmark_status
          WHERE remaining_cents > 0)                                   AS free_cents;

-- 现金跑道（月）= 可动用现金 ÷ 本期预算
CREATE VIEW v_runway AS
SELECT f.free_cents,
       b.earmarked_cents AS budget_cents,
       ROUND(f.free_cents * 1.0 / NULLIF(b.earmarked_cents, 0), 2) AS months
FROM v_free_cash f
LEFT JOIN v_period_budget b ON b.status = 'open';

-- 计划外支出（没有挂罐子的 expense）—— 漏记比错记更难查，单独露出来
CREATE VIEW v_unbudgeted AS
SELECT e.id, e.occurred_on, r.name AS resource, e.amount_cents, e.note
FROM entries e
JOIN resources r ON r.id = e.resource_id
WHERE e.entry_kind = 'expense' AND e.earmark_id IS NULL AND e.voided_at IS NULL
ORDER BY e.occurred_on DESC;
