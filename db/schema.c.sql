-- ============================================================
-- schema.c.sql —— 上岸账本 v3（按笔记 20261105-070712 定稿）
--
-- 三张表：资产 / 债务 / 收支
-- 两条约定：
--   ① 期初用一条「期初」流水，不设 opening_balance 字段
--      → 余额 = Σ进 − Σ出，一个公式管到底
--   ② 额度与计划放 budget.json，不进数据库
--
-- 三条口径：
--   金额一律 INTEGER，单位「分」
--   日期一律 TEXT 'YYYY-MM-DD'
--   现金类余额是算出来的，实物类余额是存下来的（当前估值）
-- ============================================================

PRAGMA foreign_keys = ON;

-- ------------------------------------------------------------
-- 1. 资产表
--    种类判据：「这东西能不能变成钱」
--    现金/预算账户 → 余额靠流水算
--    实物/理财/保险/债权 → 余额取「当前估值」
-- ------------------------------------------------------------
CREATE TABLE assets (
    id           INTEGER PRIMARY KEY,
    种类         TEXT    NOT NULL
                 CHECK (种类 IN ('实物', '理财', '保险', '现金', '债权', '预算账户')),
    名目         TEXT    NOT NULL,
    取得成本     INTEGER,                    -- 分；现金类不填
    取得日期     TEXT    CHECK (取得日期 IS NULL
                 OR (date(取得日期) IS NOT NULL AND date(取得日期) = 取得日期)),
    当前估值     INTEGER,                    -- 分；实物类必填，现金类不填
    估值日       TEXT    CHECK (估值日 IS NULL
                 OR (date(估值日) IS NOT NULL AND date(估值日) = 估值日)),
    用途         TEXT    CHECK (用途 IN ('自用', '外用', '闲置', '不适用')),
    状态         TEXT    NOT NULL DEFAULT '待确认'
                 CHECK (状态 IN ('在用', '待确认', '已处置')),
    备注         TEXT,
    created_at   TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
    created_by   TEXT,
    -- updated_at 不会自动变（SQLite 没有 ON UPDATE），每次改由应用层带上
    updated_at   TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
    updated_by   TEXT,
    -- 实物资产必须交代清楚「多少钱买的、哪天买的」
    CHECK (种类 <> '实物' OR (取得成本 IS NOT NULL AND 取得日期 IS NOT NULL)),
    -- 只有能算流水的种类才允许空估值；实物类不允许空
    CHECK (种类 IN ('现金', '预算账户') OR 当前估值 IS NOT NULL)
);

-- ------------------------------------------------------------
-- 2. 债务表
--    义务总额 = 含手续费的总还款额，不是本金
--    剩余义务 = 义务总额 − 期初已还×每期 − 已还款（算出来的，不存）
-- ------------------------------------------------------------
CREATE TABLE debts (
    id            INTEGER PRIMARY KEY,
    类型          TEXT    NOT NULL CHECK (类型 IN ('分期', '到期')),
    名目          TEXT    NOT NULL, 
    本金          INTEGER,                   -- 分；实际到手，算真实利率用
    义务总额      INTEGER NOT NULL DEFAULT 0,
    每期还款额    INTEGER NOT NULL DEFAULT 0,
    分期总笔数    INTEGER NOT NULL DEFAULT 0,
    -- 建账前已还期数：建账时填一次，之后**不再改**。
    -- 系统内新还的期数记在收支表（类型='还款'），由视图相加。
    -- 谁要是在还款时把这个数 +1，剩余期数会被减两次。
    建账前已还期数  INTEGER NOT NULL DEFAULT 0,
    -- 分期=首期应还日；到期=到期日
    首期应还日    TEXT    CHECK (首期应还日 IS NULL
                  OR (date(首期应还日) IS NOT NULL AND date(首期应还日) = 首期应还日)),
    每月还款日    INTEGER CHECK (每月还款日 BETWEEN 1 AND 31),
    年化利率      INTEGER NOT NULL DEFAULT 0, -- 基点：550 = 5.5%
    计息方式      TEXT    NOT NULL DEFAULT 'flat'
                  CHECK (计息方式 IN ('flat', 'revolving')),
    债权人        TEXT,
    状态          TEXT    NOT NULL DEFAULT '在还'
                  CHECK (状态 IN ('在还', '已结清', '已核销')),
    关联资产      INTEGER REFERENCES assets(id),
    备注          TEXT,
    created_at    TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
    created_by    TEXT,
    updated_at    TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
    updated_by    TEXT,
    CHECK (类型 <> '分期' OR (每期还款额 > 0 AND 分期总笔数 > 0))
);

-- ------------------------------------------------------------
-- 3. 收支表
--    发出者 / 接收者 = 这一端是资产还是债务（asset | debt | 空）
--    方向由「哪一端非空 + 标的类型」决定，不靠字符串解析
--    assets_id 装本笔涉及的资产；debts_id 装本笔涉及的债务
--    counter_assets_id 只在「两端都是资产」时用（转账/转换）
-- ------------------------------------------------------------
CREATE TABLE entries (
    id                INTEGER PRIMARY KEY,
    类型              TEXT    NOT NULL CHECK (类型 IN
                      ('期初', '收入', '支出', '借入', '借出', '冲正', '转换', '转账', '还款')),
    金额              INTEGER NOT NULL CHECK (金额 > 0),
    覆盖期数          INTEGER NOT NULL DEFAULT 1 CHECK (覆盖期数 >= 1),  -- 一笔还款抵几期（提前结清填 N，平时留 1）
    发出者            TEXT    CHECK (发出者 IN ('asset', 'debt')),
    接收者            TEXT    CHECK (接收者 IN ('asset', 'debt')),
    对手方            TEXT,
    备注              TEXT,
    occurred_on       TEXT    NOT NULL CHECK (date(occurred_on) IS NOT NULL
                                              AND date(occurred_on) = occurred_on),
    occurred_by       TEXT,
    updated_at        TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
    updated_by        TEXT,
    assets_id         INTEGER REFERENCES assets(id),
    debts_id          INTEGER REFERENCES debts(id),
    counter_assets_id INTEGER REFERENCES assets(id),   -- 转账/转换的对端资产

    -- 至少一端有标的
    CHECK (发出者 IS NOT NULL OR 接收者 IS NOT NULL),
    -- 说了是哪一端，就必须有对应的 id（NULL 安全写法）
    CHECK (发出者 IS NULL OR 发出者 <> 'asset' OR assets_id IS NOT NULL),
    CHECK (接收者 IS NULL OR 接收者 <> 'asset' OR assets_id IS NOT NULL),
    CHECK (发出者 IS NULL OR 发出者 <> 'debt'  OR debts_id  IS NOT NULL),
    CHECK (接收者 IS NULL OR 接收者 <> 'debt'  OR debts_id  IS NOT NULL),
    -- 两端都是资产时，另一端必须有 id
    CHECK (发出者 <> 'asset' OR 接收者 <> 'asset' OR counter_assets_id IS NOT NULL)
);

CREATE INDEX idx_entries_asset  ON entries(assets_id, occurred_on);
CREATE INDEX idx_entries_debt   ON entries(debts_id) WHERE debts_id IS NOT NULL;
CREATE INDEX idx_entries_month  ON entries(substr(occurred_on, 1, 7));

-- ============================================================
-- 视图：所有「数字」从这里出
-- ============================================================

-- 资产余额
--   现金/预算账户：期初流水 + Σ(进出)
--   其他种类    ：取「当前估值」
--   符号规则    ：发出者='asset' 则减，否则加（一条规则覆盖全部类型）
CREATE VIEW v_资产余额 AS
SELECT a.id,
       a.名目,
       a.种类,
       CASE WHEN a.种类 IN ('现金', '预算账户')
            THEN (SELECT COALESCE(SUM(CASE WHEN e.发出者 = 'asset'
                                           THEN -e.金额 ELSE e.金额 END), 0)
                    FROM entries e WHERE e.assets_id = a.id)
               + (SELECT COALESCE(SUM(CASE WHEN e.发出者 = 'asset'
                                           THEN e.金额 ELSE -e.金额 END), 0)
                    FROM entries e WHERE e.counter_assets_id = a.id)
            ELSE COALESCE(a.当前估值, 0) END AS 余额
FROM assets a;

-- 债务实况：剩余期数 / 剩余义务 / 漂移 / 当前月供
CREATE VIEW v_债务实况 AS
SELECT d.id,
       d.类型,
       d.名目,
       d.债权人,
       d.状态,
       d.义务总额,
       d.每期还款额,
       d.分期总笔数,
       d.建账前已还期数,
       COALESCE(p.还款笔数, 0) AS 还款笔数,
       COALESCE(p.累计覆盖期数, 0) AS 累计覆盖期数,
       COALESCE(p.还款金额, 0) AS 已还金额,
       CASE WHEN d.类型 = '分期'
            THEN MAX(d.分期总笔数 - d.建账前已还期数 - COALESCE(p.累计覆盖期数, 0), 0)
            ELSE 0 END AS 剩余期数,
       MAX(d.义务总额
           - d.建账前已还期数 * d.每期还款额
           - COALESCE(p.还款金额, 0), 0) AS 剩余义务,
       CASE WHEN d.状态 = '在还' AND d.类型 = '分期'
             AND d.分期总笔数 - d.建账前已还期数 - COALESCE(p.累计覆盖期数, 0) > 0
            THEN d.每期还款额 ELSE 0 END AS 月供
FROM debts d
LEFT JOIN (
    SELECT debts_id,
           COUNT(*)            AS 还款笔数,
           SUM(覆盖期数)        AS 累计覆盖期数,
           SUM(金额)           AS 还款金额
    FROM entries
    WHERE 类型 = '还款' AND debts_id IS NOT NULL
    GROUP BY debts_id
) p ON p.debts_id = d.id;

-- 净资产
CREATE VIEW v_净资产 AS
SELECT
    (SELECT COALESCE(SUM(余额), 0) FROM v_资产余额) AS 资产合计,
    (SELECT COALESCE(SUM(剩余义务), 0) FROM v_债务实况 WHERE 状态 = '在还') AS 负债合计,
    (SELECT COALESCE(SUM(余额), 0) FROM v_资产余额)
      - (SELECT COALESCE(SUM(剩余义务), 0) FROM v_债务实况 WHERE 状态 = '在还') AS 净资产;

-- 可动用现金：只算「现金」，预算账户和实物类都不算
CREATE VIEW v_可动用 AS
SELECT COALESCE(SUM(余额), 0) AS 可动用现金
FROM v_资产余额 WHERE 种类 = '现金';

-- 本月划入预算账户的金额（= 本月预算）
-- 注意：钱落进哪一端，要看它是「收入」（assets_id）还是「转账/转换」（counter_assets_id）
CREATE VIEW v_本月预算 AS
SELECT 月份, SUM(金额) AS 预算额
FROM (
    SELECT substr(occurred_on, 1, 7) AS 月份, 金额
    FROM entries
    WHERE 类型 IN ('转账', '转换')
      AND 发出者 = 'asset'
      AND counter_assets_id IN (SELECT id FROM assets WHERE 种类 = '预算账户')
    UNION ALL
    SELECT substr(occurred_on, 1, 7) AS 月份, 金额
    FROM entries
    WHERE 类型 = '收入'
      AND 接收者 = 'asset'
      AND assets_id IN (SELECT id FROM assets WHERE 种类 = '预算账户')
)
GROUP BY 月份;

-- 现金跑道（月）= 可动用 ÷ 本月预算
CREATE VIEW v_跑道 AS
SELECT f.可动用现金,
       b.预算额,
       ROUND(f.可动用现金 * 1.0 / NULLIF(b.预算额, 0), 2) AS 跑道月数
FROM v_可动用 f
LEFT JOIN v_本月预算 b ON b.月份 = (SELECT MAX(月份) FROM v_本月预算);
