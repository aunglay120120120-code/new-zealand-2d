CREATE TABLE IF NOT EXISTS app_results (id INTEGER PRIMARY KEY AUTOINCREMENT,result_date TEXT NOT NULL,round_time TEXT NOT NULL,result_2d TEXT NOT NULL,set_value TEXT,value_value TEXT,publish_mode TEXT DEFAULT 'schedule',auto_publish INTEGER DEFAULT 1,published_at TEXT,created_at TEXT DEFAULT CURRENT_TIMESTAMP,updated_at TEXT DEFAULT CURRENT_TIMESTAMP,UNIQUE(result_date,round_time));

CREATE TABLE IF NOT EXISTS app_market_control (control_key TEXT PRIMARY KEY, control_value TEXT NOT NULL, updated_at TEXT DEFAULT CURRENT_TIMESTAMP);
