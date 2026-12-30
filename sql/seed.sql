-- seed.sql —— 演示数据（固定 UUID，保证「migrate down → up → seed」十秒重建后完全一致）
-- 用法：见 scripts/reset.sh
-- 说明：能力元数据的 capabilities 数组是所有层的唯一来源；改这里即可新增类型，不改前端代码。

BEGIN;

-- 账号：两种角色各一人（访客走只读大屏 /wall，不占账号）
INSERT INTO app_user (id, username, display_name, password_hash, role, household_id) VALUES
  ('00000000-0000-4000-8000-000000000001', 'zhang', '张先生', '$2a$12$vCKdg0kYy.teFm0UFH6GIux0GDDz3tGuGNg2P8MI29OXdZq4ErO/O', 'admin','00000000-0000-4000-8000-000000000001'),
  ('00000000-0000-4000-8000-000000000002', 'li',    '李女士', '$2a$12$vCKdg0kYy.teFm0UFH6GIux0GDDz3tGuGNg2P8MI29OXdZq4ErO/O', 'member','00000000-0000-4000-8000-000000000001');

-- 类型模板（覆盖 6 大类：照明 / 暖通空调 / 遮阳门窗 / 影音厨电 / 环境传感 / 客厅卧室家具，共 24 个模板）
-- capabilities 的 options 一律是 {value,label} 对象：value 入库，label 给人看。
INSERT INTO item_type (key, kind, name, icons, default_width, default_depth, capabilities, driver) VALUES
  ('sofa', 'furniture', '沙发', 'sofa', 180, 80, '[]'::jsonb, NULL),
  ('table', 'furniture', '茶几', 'table', 90, 50, '[]'::jsonb, NULL),
  ('bed', 'furniture', '双人床', 'bed', 200, 180, '[]'::jsonb, NULL),
  ('wardrobe', 'furniture', '衣柜', 'home', 160, 60, '[]'::jsonb, NULL),
  ('desk', 'furniture', '书桌', 'desk', 140, 70, '[]'::jsonb, NULL),
  ('ceiling_light', 'device', '吸顶灯', 'light', 40, 40,
   '[{"key":"on","name":"开关","type":"bool","writable":true,"history":true,"default":false},
     {"key":"brightness","name":"亮度","type":"number","unit":"%","min":0,"max":100,"step":1,"writable":true,"history":true,"default":0},
     {"key":"color_temp","name":"色温","type":"number","unit":"K","min":2700,"max":6500,"step":100,"writable":true,"history":true,"default":4000}]'::jsonb, 'simulator'),
  ('lamp', 'device', '床头灯', 'lamp', 20, 20,
   '[{"key":"on","name":"开关","type":"bool","writable":true,"history":true,"default":false},
     {"key":"brightness","name":"亮度","type":"number","unit":"%","min":0,"max":100,"step":1,"writable":true,"history":true,"default":0},
     {"key":"color_temp","name":"色温","type":"number","unit":"K","min":2700,"max":6500,"step":100,"writable":true,"history":true,"default":4000}]'::jsonb, 'simulator'),
  ('desk_lamp', 'device', '智能台灯', 'lamp', 24, 24,
   '[{"key":"on","name":"开关","type":"bool","writable":true,"history":true,"default":false},
     {"key":"brightness","name":"亮度","type":"number","unit":"%","min":0,"max":100,"step":1,"writable":true,"history":true,"default":50},
     {"key":"color_temp","name":"色温","type":"number","unit":"K","min":2700,"max":6500,"step":100,"writable":true,"history":true,"default":4500}]'::jsonb, 'simulator'),
  ('mijia_desk_lamp', 'device', '米家智能台灯', 'lamp', 24, 24,
   '[{"key":"on","name":"开关","type":"bool","writable":true,"history":true,"default":false},
     {"key":"brightness","name":"亮度","type":"number","unit":"%","min":0,"max":100,"step":1,"writable":true,"history":true,"default":50},
     {"key":"color_temp","name":"色温","type":"number","unit":"K","min":2700,"max":6500,"step":100,"writable":true,"history":true,"default":4500}]'::jsonb, 'mijia-lan'),
  ('homekit_desk_lamp', 'device', 'HomeKit 台灯', 'lamp', 24, 24,
   '[{"key":"on","name":"开关","type":"bool","writable":true,"history":true,"default":false},
     {"key":"brightness","name":"亮度","type":"number","unit":"%","min":0,"max":100,"step":1,"writable":true,"history":true,"default":50},
     {"key":"color_temp","name":"色温","type":"number","unit":"K","min":2700,"max":6500,"step":100,"writable":true,"history":true,"default":4500}]'::jsonb, 'homekit-lan'),
  ('light_strip', 'device', '氛围灯带', 'lightbulb', 120, 10,
   '[{"key":"on","name":"开关","type":"bool","writable":true,"history":true,"default":false},
     {"key":"brightness","name":"亮度","type":"number","unit":"%","min":0,"max":100,"step":1,"writable":true,"history":true,"default":40},
     {"key":"color_temp","name":"色温","type":"number","unit":"K","min":2700,"max":6500,"step":100,"writable":true,"history":true,"default":3200}]'::jsonb, 'simulator'),
  ('ac', 'device', '空调', 'ac', 60, 25,
   '[{"key":"on","name":"开关","type":"bool","writable":true,"history":true,"default":false},
     {"key":"mode","name":"模式","type":"enum","options":[{"value":"cool","label":"制冷"},{"value":"heat","label":"制热"},{"value":"fan","label":"送风"}],"writable":true,"history":true,"default":"cool"},
     {"key":"target_temp","name":"目标温度","type":"number","unit":"℃","min":16,"max":30,"step":0.5,"writable":true,"history":true,"default":26},
     {"key":"fan_speed","name":"风速","type":"enum","options":[{"value":"low","label":"低"},{"value":"mid","label":"中"},{"value":"high","label":"高"},{"value":"auto","label":"自动"}],"writable":true,"history":true,"default":"auto"}]'::jsonb, 'simulator'),
  ('fan', 'device', '落地扇', 'fan', 40, 40,
   '[{"key":"on","name":"开关","type":"bool","writable":true,"history":true,"default":false},
     {"key":"speed","name":"风速","type":"enum","options":[{"value":"low","label":"低"},{"value":"mid","label":"中"},{"value":"high","label":"高"}],"writable":true,"history":true,"default":"low"}]'::jsonb, 'simulator'),
  ('curtain', 'device', '窗帘', 'curtain', 200, 10,
   '[{"key":"position","name":"开合度","type":"number","unit":"%","min":0,"max":100,"step":1,"writable":true,"history":true,"default":0}]'::jsonb, 'simulator'),
  ('smart_window', 'device', '电动推窗器', 'blinds', 150, 12,
   '[{"key":"position","name":"开启度","type":"number","unit":"%","min":0,"max":100,"step":5,"writable":true,"history":true,"default":0}]'::jsonb, 'simulator'),
  ('smart_lock', 'device', '智能门锁', 'lock', 18, 12,
   '[{"key":"locked","name":"上锁","type":"bool","writable":true,"history":true,"default":true}]'::jsonb, 'simulator'),
  ('humidifier', 'device', '加湿器', 'humidifier', 25, 25,
   '[{"key":"on","name":"开关","type":"bool","writable":true,"history":true,"default":false},
     {"key":"level","name":"档位","type":"enum","options":[{"value":"low","label":"低"},{"value":"mid","label":"中"},{"value":"high","label":"高"}],"writable":true,"history":true,"default":"low"}]'::jsonb, 'simulator'),
  ('purifier', 'device', '空气净化器', 'purifier', 30, 30,
   '[{"key":"on","name":"开关","type":"bool","writable":true,"history":true,"default":false},
     {"key":"level","name":"档位","type":"enum","options":[{"value":"low","label":"低"},{"value":"mid","label":"中"},{"value":"high","label":"高"},{"value":"auto","label":"自动"}],"writable":true,"history":true,"default":"low"}]'::jsonb, 'simulator'),
  ('smart_tv', 'device', '智能电视', 'tv', 130, 20,
   '[{"key":"on","name":"开关","type":"bool","writable":true,"history":true,"default":false},
     {"key":"volume","name":"音量","type":"number","unit":"%","min":0,"max":100,"step":2,"writable":true,"history":true,"default":30}]'::jsonb, 'simulator'),
  ('smart_plug', 'device', '智能插座', 'plug', 12, 12,
   '[{"key":"on","name":"开关","type":"bool","writable":true,"history":true,"default":false},
     {"key":"power_w","name":"实时功率","type":"number","unit":"W","min":0,"max":3500,"writable":false,"history":true,"default":0}]'::jsonb, 'simulator'),
  ('sensor_th', 'device', '温湿度传感器', 'sensor', 8, 8,
   '[{"key":"temperature","name":"温度","type":"number","unit":"℃","min":-10,"max":50,"writable":false,"history":true,"default":25},
     {"key":"humidity","name":"湿度","type":"number","unit":"%RH","min":0,"max":100,"writable":false,"history":true,"default":50}]'::jsonb, 'simulator'),
  ('sensor_lux', 'device', '光照传感器', 'sensor', 8, 8,
   '[{"key":"illuminance","name":"照度","type":"number","unit":"lux","min":0,"max":2000,"writable":false,"history":true,"default":0}]'::jsonb, 'simulator'),
  ('sensor_pir', 'device', '人体存在传感器', 'sensor', 8, 8,
   '[{"key":"occupied","name":"有人","type":"bool","writable":false,"history":true,"default":false}]'::jsonb, 'simulator'),
  ('door_sensor', 'device', '门磁', 'sensor', 6, 6,
   '[{"key":"open","name":"开合","type":"bool","writable":false,"history":true,"default":false}]'::jsonb, 'simulator')
ON CONFLICT (key) DO NOTHING;

-- 挂墙与吸顶：mount 决定物品默认贴在哪面（0002 引入），其余类型落地。
UPDATE item_type SET mount = 'wall' WHERE key IN ('curtain', 'light_strip', 'smart_window', 'smart_lock');
UPDATE item_type SET mount = 'ceiling' WHERE key = 'ceiling_light';

-- 平面图：6 房间完整住宅（客厅 12.0㎡ / 主卧 10.8㎡ / 阳台 6.0㎡ / 书房 8.6㎡ / 卫生间 6.6㎡ / 厨房 5.3㎡）
-- 保留原有客厅 (0,0)-(400,300) 四角与四墙不变，确保原有房间哈希 2a6c15cc655eea79 及所有测试兼容
INSERT INTO corner (id, x, y) VALUES
  ('00000000-0000-4000-8000-000000000101',   0,   0),
  ('00000000-0000-4000-8000-000000000102', 400,   0),
  ('00000000-0000-4000-8000-000000000103', 400, 300),
  ('00000000-0000-4000-8000-000000000104',   0, 300),
  ('00000000-0000-4000-8000-000000000105', 760,   0),
  ('00000000-0000-4000-8000-000000000106', 760, 300),
  ('00000000-0000-4000-8000-000000000107', 400, 450),
  ('00000000-0000-4000-8000-000000000108',   0, 450),
  ('00000000-0000-4000-8000-000000000109', 760, 540),
  ('00000000-0000-4000-8000-000000000110', 400, 540),
  ('00000000-0000-4000-8000-000000000111', 980,   0),
  ('00000000-0000-4000-8000-000000000112', 980, 300),
  ('00000000-0000-4000-8000-000000000113', 980, 540);

INSERT INTO wall (id, a, b) VALUES
  -- 客厅四面墙（原 UUID 与坐标完全保留）
  ('00000000-0000-4000-8000-000000000201', '00000000-0000-4000-8000-000000000101', '00000000-0000-4000-8000-000000000102'),
  ('00000000-0000-4000-8000-000000000202', '00000000-0000-4000-8000-000000000102', '00000000-0000-4000-8000-000000000103'),
  ('00000000-0000-4000-8000-000000000203', '00000000-0000-4000-8000-000000000103', '00000000-0000-4000-8000-000000000104'),
  ('00000000-0000-4000-8000-000000000204', '00000000-0000-4000-8000-000000000104', '00000000-0000-4000-8000-000000000101'),
  -- 主卧
  ('00000000-0000-4000-8000-000000000205', '00000000-0000-4000-8000-000000000102', '00000000-0000-4000-8000-000000000105'),
  ('00000000-0000-4000-8000-000000000206', '00000000-0000-4000-8000-000000000105', '00000000-0000-4000-8000-000000000106'),
  ('00000000-0000-4000-8000-000000000207', '00000000-0000-4000-8000-000000000106', '00000000-0000-4000-8000-000000000103'),
  -- 阳台
  ('00000000-0000-4000-8000-000000000208', '00000000-0000-4000-8000-000000000103', '00000000-0000-4000-8000-000000000107'),
  ('00000000-0000-4000-8000-000000000209', '00000000-0000-4000-8000-000000000107', '00000000-0000-4000-8000-000000000108'),
  ('00000000-0000-4000-8000-000000000210', '00000000-0000-4000-8000-000000000108', '00000000-0000-4000-8000-000000000104'),
  -- 书房
  ('00000000-0000-4000-8000-000000000211', '00000000-0000-4000-8000-000000000107', '00000000-0000-4000-8000-000000000110'),
  ('00000000-0000-4000-8000-000000000212', '00000000-0000-4000-8000-000000000110', '00000000-0000-4000-8000-000000000109'),
  ('00000000-0000-4000-8000-000000000213', '00000000-0000-4000-8000-000000000109', '00000000-0000-4000-8000-000000000106'),
  -- 卫生间
  ('00000000-0000-4000-8000-000000000214', '00000000-0000-4000-8000-000000000105', '00000000-0000-4000-8000-000000000111'),
  ('00000000-0000-4000-8000-000000000215', '00000000-0000-4000-8000-000000000111', '00000000-0000-4000-8000-000000000112'),
  ('00000000-0000-4000-8000-000000000216', '00000000-0000-4000-8000-000000000112', '00000000-0000-4000-8000-000000000106'),
  -- 厨房
  ('00000000-0000-4000-8000-000000000217', '00000000-0000-4000-8000-000000000112', '00000000-0000-4000-8000-000000000113'),
  ('00000000-0000-4000-8000-000000000218', '00000000-0000-4000-8000-000000000113', '00000000-0000-4000-8000-000000000109');

INSERT INTO opening (wall_id, kind, "offset", width, height, sill) VALUES
  -- 入户门与室内通道门（经几何校验：全部门洞通道与落地家具 0 碰撞）
  ('00000000-0000-4000-8000-000000000201', 'door',   280,  90, 210,  0),
  ('00000000-0000-4000-8000-000000000202', 'door',   195,  85, 210,  0),
  ('00000000-0000-4000-8000-000000000203', 'door',    30, 120, 210,  0),
  ('00000000-0000-4000-8000-000000000207', 'door',    20,  85, 210,  0),
  ('00000000-0000-4000-8000-000000000206', 'door',    15,  80, 210,  0),
  ('00000000-0000-4000-8000-000000000213', 'door',   120,  85, 210,  0),
  -- 外墙采光窗
  ('00000000-0000-4000-8000-000000000204', 'window',  70, 150, 130, 90),
  ('00000000-0000-4000-8000-000000000205', 'window',  90, 180, 130, 90),
  ('00000000-0000-4000-8000-000000000209', 'window',  60, 260, 140, 85),
  ('00000000-0000-4000-8000-000000000212', 'window', 100, 160, 130, 90),
  ('00000000-0000-4000-8000-000000000215', 'window',  90, 100, 100, 110),
  ('00000000-0000-4000-8000-000000000217', 'window',  60, 120, 110, 100);

-- 房间命名：geometry 由墙推导，这里只存名字与用途（主键是环多边形的 FNV-64a 哈希）
INSERT INTO room_name (polygon_hash, name, kind) VALUES
  ('2a6c15cc655eea79', '客厅',   'living'),
  ('55a63f4ca5fd6291', '主卧',   'bedroom'),
  ('77fb3427c37a8499', '阳台',   'balcony'),
  ('b33bb3f23b82fddf', '书房',   'study'),
  ('8eb17f29f5809e9d', '卫生间', 'bathroom'),
  ('ca005ba80546de7d', '厨房',   'kitchen');

-- 物品：家具与设备同表；坐标为平面坐标（cm）
INSERT INTO item (id, type_key, name, room_hash, x, y, rotation, wall_id, wall_offset) VALUES
  -- 客厅（保留原 UUID 301–306、401–402，确保所有内置场景与测试兼容）
  ('00000000-0000-4000-8000-000000000301', 'ceiling_light', '客厅主灯',   '2a6c15cc655eea79', 200, 150,   0, NULL, NULL),
  ('00000000-0000-4000-8000-000000000302', 'ac',            '客厅空调',   '2a6c15cc655eea79', 220,  22,   0, NULL, NULL),
  ('00000000-0000-4000-8000-000000000303', 'curtain',       '客厅窗帘',   '2a6c15cc655eea79', 290, 300, 180, '00000000-0000-4000-8000-000000000203', 110),
  ('00000000-0000-4000-8000-000000000304', 'sensor_th',     '客厅温湿度', '2a6c15cc655eea79', 380, 120,   0, NULL, NULL),
  ('00000000-0000-4000-8000-000000000305', 'sensor_lux',    '客厅光照',   '2a6c15cc655eea79', 380,  70,   0, NULL, NULL),
  ('00000000-0000-4000-8000-000000000306', 'sensor_pir',    '客厅人体',   '2a6c15cc655eea79', 240,  40,   0, NULL, NULL),
  ('00000000-0000-4000-8000-000000000401', 'sofa',          '三人沙发',   '2a6c15cc655eea79', 115,  55,   0, NULL, NULL),
  ('00000000-0000-4000-8000-000000000402', 'table',         '茶几',       '2a6c15cc655eea79', 115, 145,   0, NULL, NULL),
  ('00000000-0000-4000-8000-000000000307', 'smart_tv',      '客厅电视',   '2a6c15cc655eea79', 115, 278, 180, NULL, NULL),
  ('00000000-0000-4000-8000-000000000308', 'fan',           '客厅落地扇', '2a6c15cc655eea79',  35, 220,   0, NULL, NULL),
  ('00000000-0000-4000-8000-000000000309', 'smart_lock',    '入户门锁',   '2a6c15cc655eea79', 325,   0,   0, '00000000-0000-4000-8000-000000000201', 325),
  -- 主卧
  ('00000000-0000-4000-8000-000000000403', 'bed',           '主卧双人床', '55a63f4ca5fd6291', 555, 100,   0, NULL, NULL),
  ('00000000-0000-4000-8000-000000000404', 'wardrobe',      '主卧衣柜',   '55a63f4ca5fd6291', 535, 262, 180, NULL, NULL),
  ('00000000-0000-4000-8000-000000000310', 'ceiling_light', '主卧主灯',   '55a63f4ca5fd6291', 580, 150,   0, NULL, NULL),
  ('00000000-0000-4000-8000-000000000311', 'lamp',          '主卧床头灯', '55a63f4ca5fd6291', 432,  42,   0, NULL, NULL),
  ('00000000-0000-4000-8000-000000000312', 'ac',            '主卧空调',   '55a63f4ca5fd6291', 735, 180,  90, NULL, NULL),
  ('00000000-0000-4000-8000-000000000313', 'curtain',       '主卧窗帘',   '55a63f4ca5fd6291', 580,   0,   0, '00000000-0000-4000-8000-000000000205', 180),
  -- 书房（书房台灯放于书房书桌上方，3D 自动抬高到桌面）
  ('00000000-0000-4000-8000-000000000405', 'desk',          '书房书桌',   'b33bb3f23b82fddf', 530, 495, 180, NULL, NULL),
  ('00000000-0000-4000-8000-000000000314', 'desk_lamp',     '书房台灯',   'b33bb3f23b82fddf', 575, 488,   0, NULL, NULL),
  ('00000000-0000-4000-8000-000000000315', 'purifier',      '空气净化器', 'b33bb3f23b82fddf', 430, 340,   0, NULL, NULL),
  ('00000000-0000-4000-8000-000000000316', 'light_strip',   '书房灯带',   'b33bb3f23b82fddf', 580, 540, 180, '00000000-0000-4000-8000-000000000212', 180),
  -- 阳台 / 卫生间 / 厨房
  ('00000000-0000-4000-8000-000000000317', 'smart_window',  '阳台推窗器', '77fb3427c37a8499', 200, 450, 180, '00000000-0000-4000-8000-000000000209', 200),
  ('00000000-0000-4000-8000-000000000318', 'humidifier',    '卫生间加湿器','8eb17f29f5809e9d', 900, 220,   0, NULL, NULL),
  ('00000000-0000-4000-8000-000000000319', 'smart_plug',    '厨房智能插座','ca005ba80546de7d', 930, 460,   0, NULL, NULL)
ON CONFLICT (id) DO NOTHING;

-- 初始状态：设备当前值与只读传感器的读数
INSERT INTO capability_state (item_id, capability_key, value, source, updated_at) VALUES
  ('00000000-0000-4000-8000-000000000301', 'on',          'true'::jsonb,   'device', now()),
  ('00000000-0000-4000-8000-000000000301', 'brightness',  '75'::jsonb,     'device', now()),
  ('00000000-0000-4000-8000-000000000301', 'color_temp',  '4000'::jsonb,   'device', now()),
  ('00000000-0000-4000-8000-000000000302', 'on',          'false'::jsonb,  'device', now()),
  ('00000000-0000-4000-8000-000000000302', 'mode',        '"cool"'::jsonb, 'device', now()),
  ('00000000-0000-4000-8000-000000000302', 'target_temp', '26'::jsonb,     'device', now()),
  ('00000000-0000-4000-8000-000000000302', 'fan_speed',   '"auto"'::jsonb, 'device', now()),
  ('00000000-0000-4000-8000-000000000303', 'position',    '35'::jsonb,     'device', now()),
  ('00000000-0000-4000-8000-000000000304', 'temperature', '31.5'::jsonb,   'device', now()),
  ('00000000-0000-4000-8000-000000000304', 'humidity',    '68'::jsonb,     'device', now()),
  ('00000000-0000-4000-8000-000000000305', 'illuminance', '1200'::jsonb,   'device', now()),
  ('00000000-0000-4000-8000-000000000306', 'occupied',    'true'::jsonb,   'device', now()),
  ('00000000-0000-4000-8000-000000000307', 'on',          'true'::jsonb,   'device', now()),
  ('00000000-0000-4000-8000-000000000307', 'volume',      '32'::jsonb,     'device', now()),
  ('00000000-0000-4000-8000-000000000308', 'on',          'true'::jsonb,   'device', now()),
  ('00000000-0000-4000-8000-000000000308', 'speed',       '"mid"'::jsonb,  'device', now()),
  ('00000000-0000-4000-8000-000000000309', 'locked',      'true'::jsonb,   'device', now()),
  ('00000000-0000-4000-8000-000000000310', 'on',          'false'::jsonb,  'device', now()),
  ('00000000-0000-4000-8000-000000000310', 'brightness',  '60'::jsonb,     'device', now()),
  ('00000000-0000-4000-8000-000000000310', 'color_temp',  '3200'::jsonb,   'device', now()),
  ('00000000-0000-4000-8000-000000000311', 'on',          'true'::jsonb,   'device', now()),
  ('00000000-0000-4000-8000-000000000311', 'brightness',  '45'::jsonb,     'device', now()),
  ('00000000-0000-4000-8000-000000000311', 'color_temp',  '2800'::jsonb,   'device', now()),
  ('00000000-0000-4000-8000-000000000312', 'on',          'false'::jsonb,  'device', now()),
  ('00000000-0000-4000-8000-000000000312', 'mode',        '"cool"'::jsonb, 'device', now()),
  ('00000000-0000-4000-8000-000000000312', 'target_temp', '25'::jsonb,     'device', now()),
  ('00000000-0000-4000-8000-000000000312', 'fan_speed',   '"low"'::jsonb,  'device', now()),
  ('00000000-0000-4000-8000-000000000313', 'position',    '50'::jsonb,     'device', now()),
  ('00000000-0000-4000-8000-000000000314', 'on',          'true'::jsonb,   'device', now()),
  ('00000000-0000-4000-8000-000000000314', 'brightness',  '80'::jsonb,     'device', now()),
  ('00000000-0000-4000-8000-000000000314', 'color_temp',  '4800'::jsonb,   'device', now()),
  ('00000000-0000-4000-8000-000000000315', 'on',          'true'::jsonb,   'device', now()),
  ('00000000-0000-4000-8000-000000000315', 'level',       '"auto"'::jsonb, 'device', now()),
  ('00000000-0000-4000-8000-000000000316', 'on',          'true'::jsonb,   'device', now()),
  ('00000000-0000-4000-8000-000000000316', 'brightness',  '55'::jsonb,     'device', now()),
  ('00000000-0000-4000-8000-000000000316', 'color_temp',  '3000'::jsonb,   'device', now()),
  ('00000000-0000-4000-8000-000000000317', 'position',    '25'::jsonb,     'device', now()),
  ('00000000-0000-4000-8000-000000000318', 'on',          'false'::jsonb,  'device', now()),
  ('00000000-0000-4000-8000-000000000318', 'level',       '"low"'::jsonb,  'device', now()),
  ('00000000-0000-4000-8000-000000000319', 'on',          'true'::jsonb,   'device', now()),
  ('00000000-0000-4000-8000-000000000319', 'power_w',     '420'::jsonb,    'device', now())
ON CONFLICT (item_id, capability_key) DO UPDATE
SET value = EXCLUDED.value, source = EXCLUDED.source, updated_at = EXCLUDED.updated_at;

-- 五个内置场景模板（脚本语义——顶层守卫 + 有序步骤 + 延时 + 条件分支 + 动态舒适温控）
INSERT INTO mode (id, name, definition, run_mode, created_by) VALUES
  ('00000000-0000-4000-8000-000000000501', '回家', '{
     "version": 1,
     "guard": {
       "all": [
         {"itemId":"00000000-0000-4000-8000-000000000306","capability":"occupied","op":"==","value":true}
       ]
     },
     "defaults": {"continueOnError": false},
     "steps": [
       {"nodeId":"s1","type":"action","alias":"开客厅灯","itemId":"00000000-0000-4000-8000-000000000301","capability":"on","value":true},
       {"nodeId":"s2","type":"action","alias":"灯调到 70%","itemId":"00000000-0000-4000-8000-000000000301","capability":"brightness","value":70},
       {"nodeId":"s3","type":"delay","alias":"等 2 秒","ms":2000},
       {"nodeId":"s4","type":"action","alias":"关窗帘","itemId":"00000000-0000-4000-8000-000000000303","capability":"position","value":0},
       {"nodeId":"s5","type":"action","alias":"空调舒适温控","itemId":"00000000-0000-4000-8000-000000000302","capability":"target_temp","valueFrom":"comfort"}
     ]
   }'::jsonb, 'restart', '00000000-0000-4000-8000-000000000001'),
  ('00000000-0000-4000-8000-000000000502', '离家', '{
     "version": 1,
     "defaults": {"continueOnError": true},
     "steps": [
       {"nodeId":"l1","type":"action","alias":"关客厅主灯","itemId":"00000000-0000-4000-8000-000000000301","capability":"on","value":false},
       {"nodeId":"l2","type":"action","alias":"关客厅空调","itemId":"00000000-0000-4000-8000-000000000302","capability":"on","value":false},
       {"nodeId":"l3","type":"delay","alias":"等 1 秒","ms":1000},
       {"nodeId":"l4","type":"action","alias":"关客厅窗帘","itemId":"00000000-0000-4000-8000-000000000303","capability":"position","value":0}
     ]
   }'::jsonb, 'restart', '00000000-0000-4000-8000-000000000001'),
  ('00000000-0000-4000-8000-000000000503', '睡眠', '{
     "version": 1,
     "defaults": {"continueOnError": true},
     "steps": [
       {"nodeId":"sl1","type":"action","alias":"主灯调暗至 15%","itemId":"00000000-0000-4000-8000-000000000301","capability":"brightness","value":15},
       {"nodeId":"sl2","type":"action","alias":"关窗帘","itemId":"00000000-0000-4000-8000-000000000303","capability":"position","value":0},
       {"nodeId":"sl3","type":"action","alias":"空调睡眠舒适温控","itemId":"00000000-0000-4000-8000-000000000302","capability":"target_temp","valueFrom":"comfort"},
       {"nodeId":"sl4","type":"delay","alias":"等 2 秒关主灯","ms":2000},
       {"nodeId":"sl5","type":"action","alias":"关客厅主灯","itemId":"00000000-0000-4000-8000-000000000301","capability":"on","value":false}
     ]
   }'::jsonb, 'restart', '00000000-0000-4000-8000-000000000001'),
  ('00000000-0000-4000-8000-000000000504', '夜起', '{
     "version": 1,
     "guard": {
       "all": [
         {"itemId":"00000000-0000-4000-8000-000000000305","capability":"illuminance","op":"<","value":50}
       ]
     },
     "defaults": {"continueOnError": false},
     "steps": [
       {"nodeId":"n2","type":"action","alias":"亮度设为 8%","itemId":"00000000-0000-4000-8000-000000000301","capability":"brightness","value":8},
       {"nodeId":"n3","type":"action","alias":"暖色温 2700K","itemId":"00000000-0000-4000-8000-000000000301","capability":"color_temp","value":2700},
       {"nodeId":"n1","type":"action","alias":"微亮开灯","itemId":"00000000-0000-4000-8000-000000000301","capability":"on","value":true}
     ]
   }'::jsonb, 'single', '00000000-0000-4000-8000-000000000001'),
  ('00000000-0000-4000-8000-000000000505', '补眠', '{
     "version": 1,
     "defaults": {"continueOnError": true},
     "steps": [
       {"nodeId":"np1","type":"action","alias":"拉严窗帘","itemId":"00000000-0000-4000-8000-000000000303","capability":"position","value":0},
       {"nodeId":"np2","type":"choose","alias":"若照度偏高则确认关灯","when":{"all":[{"itemId":"00000000-0000-4000-8000-000000000305","capability":"illuminance","op":">","value":100}]},
        "then":[{"nodeId":"np2a","type":"action","alias":"关客厅主灯","itemId":"00000000-0000-4000-8000-000000000301","capability":"on","value":false}],
        "else":[]},
       {"nodeId":"np3","type":"action","alias":"空调舒适温控","itemId":"00000000-0000-4000-8000-000000000302","capability":"target_temp","valueFrom":"comfort"}
     ]
   }'::jsonb, 'restart', '00000000-0000-4000-8000-000000000001')
ON CONFLICT (id) DO NOTHING;

COMMIT;
