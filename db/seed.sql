-- ============================================================
-- seed.sql · 期初快照【演示数据】
-- 说明：本仓库为求职展示项目，金额与备注均为虚构演示数据，
--       表结构与字段语义保持与真实设计一致。
-- ============================================================

-- 账户：期初只记快照余额，历史流水不入库
INSERT INTO accounts (id, name, role, kind, opening_balance_cents, note) VALUES
    (1, '建行(预算账户)', 'budget',  'bank', 123456,  '演示数据：期初快照'),
    (2, '工行(归集账户)', 'reserve', 'bank', 654321,  '演示数据：归集余额'),
    (3, '支付宝花呗',     'reserve', 'credit',    0,  '演示数据：已还清，仅留档');

-- 额度：fixed = 预扣类；flex = 私库类
INSERT INTO envelopes (id, name, kind, monthly_cents, sort_order, note) VALUES
    (1, '房租物业', 'fixed',  20000, 10, '演示数据：200/月'),
    (2, '水电',     'fixed',  15000, 20, '演示数据：水20 + 电130/月'),
    (3, 'token',    'fixed',  20000, 30, '演示数据：AI 额度 200/月'),
    (4, '餐费',     'flex',  100000, 40, '演示数据：1000/月'),
    (5, '零食',     'flex',   50000, 50, '演示数据：500/月'),
    (6, '耐用品',   'flex',    2000, 60, '演示数据：只管大件；小件在餐费里匀');

-- 债务：两笔分期演示（义务总额 = 期数 × 每期还款）
INSERT INTO debts (id, name, kind, obligation_total_cents, installment_cents,
                   periods_total, baseline_paid_periods, due_day, grace_day,
                   rate_bp, rate_kind, status, note) VALUES
    (1, '单笔分期', 'installment', 1800000, 60000, 30, 2, 28, 3, 550, 'flat', 'active',
       '演示数据：剩28期；月还款降为 600'),
    (2, '现金分期', 'installment', 1200000, 120000, 10, 2, 28, 3, 800, 'flat', 'active',
       '演示数据：剩8期；优先还'),
    (3, '花呗',     'due',                 0,     0,  0, 0, 20, 3,   0, 'flat', 'cleared',
       '演示数据：到期类；已还清');

-- 无流水：期初快照已经把余额写死在 accounts.opening_balance_cents
