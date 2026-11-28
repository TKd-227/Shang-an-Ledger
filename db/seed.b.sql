-- ============================================================
-- seed.b.sql · 期初快照【演示数据】
-- 说明：结构同真实设计，数字均为虚构演示数据。
-- ============================================================

-- 资源
INSERT INTO resources (id, name, kind, subtype, purpose, liquidity,
                       opening_balance_cents, note) VALUES
    (1, '建行(预算账户)', 'cash', '银行卡', 'na', 'liquid', 123456,
        '演示数据：期初快照'),
    (2, '工行(归集账户)', 'cash', '银行卡', 'na', 'liquid', 654321,
        '演示数据：归集余额');

-- 债务
INSERT INTO debts (id, name, kind, creditor, obligation_total_cents, installment_cents,
                   periods_total, baseline_paid_periods, due_day, grace_day,
                   rate_bp, rate_kind, status, note) VALUES
    (1, '单笔分期', 'installment', '银行', 1800000, 60000, 30, 2, 28, 3, 550, 'flat', 'active',
        '演示数据：剩28期'),
    (2, '现金分期', 'installment', '银行', 1200000, 120000, 10, 2, 28, 3, 800, 'flat', 'active',
        '演示数据：剩8期；优先还'),
    (3, '花呗',     'due',         '支付宝',       0,      0,  0, 0, 20, 3,   0, 'flat', 'cleared',
        '演示数据：已还清');

-- 预算周期：11 月
INSERT INTO budget_periods (id, label, period_type, start_on, end_on,
                            allocation_cents, allocated_on, resource_id, status, note) VALUES
    (1, '2026-11', 'month', '2026-11-01', '2026-11-30', 500000, '2026-11-01', 1, 'open',
        '演示数据：本月预算 5000');

-- 预扣罐
INSERT INTO earmarks (period_id, name, kind, amount_cents, destination,
                      destination_debt_id, sort_order, note) VALUES
    (1, '房租物业',      'consume', 20000,  'none',  NULL, 10, '演示数据：200/月'),
    (1, '水电',          'consume', 15000,  'none',  NULL, 20, '演示数据：水20 + 电130'),
    (1, 'token',         'consume', 20000,  'none',  NULL, 30, '演示数据：AI 额度'),
    (1, '单笔分期应还',  'convert', 60000,  'debt',  1,    40, '演示数据：月底主动还；宽限到次月3号'),
    (1, '现金分期应还',  'convert', 120000, 'debt',  2,    50, '演示数据：优先还'),
    (1, '餐费',          'flex',    100000, 'none',  NULL, 60, '演示数据：1000/月'),
    (1, '零食',          'flex',    50000,  'none',  NULL, 70, '演示数据：500/月'),
    (1, '耐用品',        'flex',    2000,   'none',  NULL, 80, '演示数据：只管大件');
