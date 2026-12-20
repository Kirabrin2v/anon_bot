const ConfigParser = require('configparser');
const fs = require("fs");
const path = require("path");
const sqlite = require("better-sqlite3");
const Vec3 = require("vec3");

const { get_bot } = require(path.join(BASE_DIR, 'init.js'))
const { random_choice } = require(path.join(BASE_DIR, 'utils', 'random.js'))
const { BaseModule } = require(path.join(__dirname, "..", "base.js"))

const MODULE_NAME = "snowballs";
const HELP = "Награда за пуляние снежков";
const INTERVAL_CHECK_ACTIONS = 1000;
const STRUCTURE = {
    balance: {
        _description: "Количество денег, заработанных за брошенные в игроков снежки"
    },
    stats: {
        _description: "Статистика попаданий"
    },
    list: {
        num_page: {
            _type: "int",
            _description: "Номер страницы"
        },
        _description: "Последние попадания"
    },
    top: {
        num_page: {
            _type: "int",
            _default: 1,
            _description: "Номер страницы"
        },
        _description: "Лидеры по сумме заработанного"
    },
    get: {
        _description: "Вывести все доступные деньги"
    },
    info: {
        _description: "Информация о конкурсе",
        general: {
            _description: "Общая информация",
            _default: true
        },
        reward: {
            _description: "От чего зависит награда"
        },
        withdraw: {
            _description: "Как вывести деньги"
        },
        cmds: {
            _description: "Список команд"
        }
    },
    auto: {
        _description: "Автовывод денег при большом балансе",
        on: {
            _description: "Включить автовывод"
        },
        off: {
            _description: "Выключить автовывод"
        },
        status: {
            _description: "Текущее состояние автовывода"
        }
    }
};

const MAX_MESSAGE_LENGTH = 200;                   // Максимальная длина одного сообщения в чат
const EVENT_TICK_INTERVAL_MS = 60 * 1000;         // Как часто проверяется старт конкурса и нужно ли напомнить о нём
const PROMO_INTERVAL_MS = 24 * 60 * 60 * 1000;    // Не чаще одного раза в сутки
const ERROR_REPORT_COOLDOWN_MS = 60 * 60 * 1000;  // Одинаковая ошибка таймера отправляется в лог не чаще раза в час
const SNOWBALL_TTL_MS = 30 * 1000;
const STATE_PATH = path.join(__dirname, "event_state.json");

const bot = get_bot()

const db = new sqlite(
    path.join(__dirname, "snowballs.db")
);

try {
    db.pragma("journal_mode = WAL")
    db.pragma("synchronous = NORMAL")
} catch (error) {
    console.log("[snowballs] Не удалось включить WAL для БД:", error)
}

const statement_cache = new Map()

function prepare_cached(sql) {
    let statement = statement_cache.get(sql)
    if (!statement) {
        statement = db.prepare(sql)
        statement_cache.set(sql, statement)
    }
    return statement
}

try {
    const columns = db.pragma("table_info(snowball_hits)")
    if (columns.length > 0 && !columns.some((column) => column.name === "reward")) {
        db.exec("ALTER TABLE snowball_hits ADD COLUMN reward INTEGER NOT NULL DEFAULT 0")
    }
} catch (error) {
    console.log("[snowballs] Не удалось добавить колонку reward в snowball_hits:", error)
}

const config = new ConfigParser();
config.read(path.join(__dirname, "config.ini"))

function get_config_value(section, key) {
    try {
        const value = config.get(section, key)
        return typeof value === "string" ? value.trim() : undefined
    } catch (error) {
        return undefined
    }
}

function parse_event_start(raw) {
    if (!raw) {
        throw new Error("В config.ini модуля не задан [event] start_date (например, 2026-12-20T22:00:00+03:00)")
    }
    const timestamp = new Date(raw).getTime()
    if (Number.isNaN(timestamp)) {
        throw new Error(`Не удалось разобрать [event] start_date: "${raw}". Ожидается формат 2026-12-20T22:00:00+03:00`)
    }
    return timestamp
}

function parse_event_end(raw, start_ts) {
    if (!raw) {return undefined}
    const timestamp = new Date(raw).getTime()
    if (Number.isNaN(timestamp)) {
        throw new Error(`Не удалось разобрать [event] end_date: "${raw}". Ожидается формат 2027-01-10T23:59:59+03:00`)
    }
    if (timestamp <= start_ts) {
        throw new Error("[event] end_date должна быть позже start_date")
    }
    return timestamp
}

function parse_display_timezone(raw) {
    if (!raw) {return undefined}
    try {
        new Intl.DateTimeFormat("ru-RU", { timeZone: raw })
        return raw
    } catch (error) {
        console.log(`[snowballs] Неверный [event] display_timezone "${raw}", используется часовой пояс сервера`)
        return undefined
    }
}

const phrases = {};
phrases["auto_send_reward"] = JSON.parse(config.get("phrases", "auto_send_reward"))

// Настройки конкурса
const EVENT_START_TS = parse_event_start(get_config_value("event", "start_date"))
const EVENT_END_TS = parse_event_end(get_config_value("event", "end_date"), EVENT_START_TS)
const DISPLAY_TIMEZONE = parse_display_timezone(get_config_value("event", "display_timezone"))
const PROMO_TEXT = get_config_value("event", "promo_text")
const PROMO_LINK = get_config_value("event", "promo_link")

function format_date(timestamp) {
    const options = {
        day: "2-digit",
        month: "2-digit",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        timeZoneName: "short"
    }
    if (DISPLAY_TIMEZONE) {
        options.timeZone = DISPLAY_TIMEZONE
    }
    return new Intl.DateTimeFormat("ru-RU", options).format(timestamp)
}

function quote_identifier(name) {
    return `"${name.replaceAll('"', '""')}"`
}


class SnowballsModule extends BaseModule {
    constructor () {
        super(MODULE_NAME, HELP, STRUCTURE, INTERVAL_CHECK_ACTIONS)

        this.SNOWBALL_REWARD_CONFIG = {
            base_reward: 1,

            hits: {
                min_multiplier: 0.01,
                max_multiplier: 100.0,
                softness: 1.5
            },

            distance: {
                max_distance: 40,
                multiplier: 1.5
            },

            velocity: {
                max_speed: 0.8,
                multiplier: 1.3
            }
        };

        this.AUTO_WITHDRAW_THRESHOLD = 10000;  // Автовывод от этой суммы
        this.MANUAL_WITHDRAW_MIN = 100;        // Ручной вывод командой get от этой суммы

        this.start_ts = EVENT_START_TS
        this.end_ts = EVENT_END_TS
        this.state = this.load_state()
        this.promo_message = this.build_promo_message()

        this.last_error_key = undefined
        this.last_error_at = 0

        this.snowballs = new Map()

        this.record_hit = db.transaction((shooter, target, distance, delta_position, target_velocity) => {
            const hits_count = this.get_hits_count(shooter, target)
            const reward = this.calculate_snowball_reward({
                hits_count,
                distance,
                target_velocity
            })

            this.add_balance(shooter, reward)
            this.add_hit(shooter, target, distance, delta_position, reward)

            const balance = this.get_balance(shooter)
            if (balance >= this.AUTO_WITHDRAW_THRESHOLD && this.is_auto_withdraw_enabled(shooter)) {
                this.subtract_balance(shooter, balance)
                return balance
            }
            return 0
        })

        this.start_events()
    }

    initialize() {
        try {
            this.ensure_clean_before_start()
        } catch (error) {
            this.report_error(error, "initialize")
        }

        this.event_timer = setInterval(() => {
            try {
                this.tick()
            } catch (error) {
                this.report_error(error, "tick")
            }
        }, EVENT_TICK_INTERVAL_MS)
    }

    // ---------- Служебное ----------

    report_error(error, where) {
        if (!(error instanceof Error)) {
            error = new Error(String(error))
        }
        const key = `${where}:${error.message}`
        const now = Date.now()
        if (key === this.last_error_key && now - this.last_error_at < ERROR_REPORT_COOLDOWN_MS) {
            return;
        }
        this.last_error_key = key
        this.last_error_at = now

        console.log(`[snowballs] Ошибка (${where}):`, error)
        this.actions.push({
            type: "error",
            content: {
                date_time: new Date(),
                module_name: this.module_name,
                error: error,
                args: [where]
            }
        })
    }

    limit_message(text) {
        if (text.length <= MAX_MESSAGE_LENGTH) {
            return text
        }
        console.log(`[snowballs] Сообщение длиннее ${MAX_MESSAGE_LENGTH} символов (${text.length}), оно обрезано: ${text}`)
        return text.slice(0, MAX_MESSAGE_LENGTH - 1).trimEnd() + "…"
    }

    // ---------- Состояние ----------

    load_state() {
        const state = { last_promo_at: 0, auto_withdraw_disabled: [] }
        try {
            const parsed = JSON.parse(fs.readFileSync(STATE_PATH, "utf8"))
            if (Number.isFinite(parsed.last_promo_at)) {
                state.last_promo_at = parsed.last_promo_at
            }
            if (Array.isArray(parsed.auto_withdraw_disabled)) {
                state.auto_withdraw_disabled = parsed.auto_withdraw_disabled.filter((nick) => typeof nick === "string")
            }
        } catch (error) {
            if (error.code !== "ENOENT") {
                console.log("[snowballs] Не удалось прочитать event_state.json, используются значения по умолчанию:", error)
            }
        }
        return state
    }

    save_state() {
        try {
            const tmp_path = `${STATE_PATH}.tmp`
            fs.writeFileSync(tmp_path, JSON.stringify(this.state, null, 2))
            fs.renameSync(tmp_path, STATE_PATH)
        } catch (error) {
            this.report_error(error, "save_state")
        }
    }

    // ---------- Старт конкурса и подготовка БД ----------

    is_started(now = Date.now()) {
        return now >= this.start_ts
    }

    is_ended(now = Date.now()) {
        return this.end_ts !== undefined && now >= this.end_ts
    }

    is_active(now = Date.now()) {
        return this.is_started(now) && !this.is_ended(now)
    }

    list_user_tables() {
        return db.prepare(`
            SELECT name
            FROM sqlite_master
            WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
        `).all().map((row) => row.name)
    }

    is_db_empty() {
        return this.list_user_tables().every((table) => {
            return db.prepare(`SELECT 1 FROM ${quote_identifier(table)} LIMIT 1`).get() === undefined
        })
    }

    backup_db() {
        const stamp = new Date().toISOString().replace(/[:.]/g, "-")
        let backup_path = path.join(__dirname, `snowballs_backup_${stamp}.db`)
        // VACUUM INTO не перезаписывает существующие файлы
        for (let i = 1; fs.existsSync(backup_path); i++) {
            backup_path = path.join(__dirname, `snowballs_backup_${stamp}_${i}.db`)
        }
        db.prepare("VACUUM INTO ?").run(backup_path)

        if (!fs.existsSync(backup_path) || fs.statSync(backup_path).size === 0) {
            throw new Error(`Резервная копия не создана: ${backup_path}`)
        }
        return backup_path
    }

    wipe_db() {
        const tables = this.list_user_tables()
        const has_sequence_table = db.prepare(
            "SELECT 1 FROM sqlite_master WHERE name = 'sqlite_sequence'"
        ).get() !== undefined

        db.transaction(() => {
            for (const table of tables) {
                db.prepare(`DELETE FROM ${quote_identifier(table)}`).run()
            }
            if (has_sequence_table) {
                db.prepare("DELETE FROM sqlite_sequence").run()
            }
        })()
    }

    ensure_clean_before_start(now = Date.now()) {
        if (this.is_started(now) || this.is_db_empty()) {
            return;
        }
        const backup_path = this.backup_db()
        this.wipe_db()
        console.log(`[snowballs] Конкурс ещё не начался, а БД была не пуста. Резервная копия: ${backup_path}. БД очищена`)
    }

    // ---------- Напоминание об участии ----------

    build_promo_message() {
        if (!PROMO_TEXT || !PROMO_LINK) {
            console.log("[snowballs] В config.ini не заданы [event] promo_text и promo_link, ежедневное напоминание отключено")
            return undefined
        }

        let text = PROMO_TEXT
        const max_text_length = MAX_MESSAGE_LENGTH - PROMO_LINK.length - 1
        if (max_text_length < 1) {
            console.log("[snowballs] [event] promo_link слишком длинная для одного сообщения, ежедневное напоминание отключено")
            return undefined
        }
        if (text.length > max_text_length) {
            console.log(`[snowballs] [event] promo_text не помещается вместе со ссылкой в ${MAX_MESSAGE_LENGTH} символов и будет обрезан`)
            text = text.slice(0, max_text_length - 1).trimEnd() + "…"
        }
        return `${text} ${PROMO_LINK}`
    }

    maybe_send_promo(now = Date.now()) {
        if (!this.promo_message || this.is_ended(now)) {return;}

        const elapsed = now - this.state.last_promo_at
        if (elapsed >= 0 && elapsed < PROMO_INTERVAL_MS) {return;}

        this.state.last_promo_at = now
        this.actions.push({
            type: "answ",
            content: {
                message: this.promo_message,
                type_chat: "ГЛ"
            }
        })
        this.save_state()
    }

    sweep_snowballs(now = Date.now()) {
        for (const [id, data] of this.snowballs) {
            if (now - data.lastUpdate > SNOWBALL_TTL_MS) {
                this.snowballs.delete(id)
            }
        }
    }

    tick(now = Date.now()) {
        this.sweep_snowballs(now)
        this.ensure_clean_before_start(now)
        this.maybe_send_promo(now)
    }

    // ---------- Автовывод ----------

    is_auto_withdraw_enabled(nick) {
        return !this.state.auto_withdraw_disabled.includes(nick)
    }

    set_auto_withdraw(nick, enabled) {
        const disabled = this.state.auto_withdraw_disabled
        const index = disabled.indexOf(nick)
        if (enabled && index !== -1) {
            disabled.splice(index, 1)
        } else if (!enabled && index === -1) {
            disabled.push(nick)
        }
        this.save_state()
    }

    // ---------- БД ----------

    create_user_balance(nick, starting_balance = 0) {
        const stmt = prepare_cached(`
            INSERT OR IGNORE INTO user_balance (nick, balance)
            VALUES (?, ?)
        `);
        stmt.run([nick, starting_balance]);
    }

    delete_user_balance(nick) {
        const stmt = prepare_cached(`
            DELETE FROM user_balance
            WHERE nick = ?
        `);
        stmt.run([nick]);
    }

    ensure_user_balance(nick) {
        prepare_cached(`
            INSERT OR IGNORE INTO user_balance (nick, balance)
            VALUES (?, 0)
        `).run(nick);
    }

    add_balance(nick, amount) {
        const stmt = prepare_cached(`
            INSERT INTO user_balance (nick, balance)
            VALUES (?, ?)
            ON CONFLICT(nick) DO UPDATE SET balance = balance + excluded.balance
        `);
        stmt.run([nick, amount]);
    }

    subtract_balance(nick, amount) {
        this.ensure_user_balance(nick);

        const stmt = prepare_cached(`
            UPDATE user_balance
            SET balance = balance - ?
            WHERE nick = ?
        `);
        stmt.run([amount, nick]);
    }

    get_balance(nick) {
        const row = prepare_cached(`
            SELECT balance
            FROM user_balance
            WHERE nick = ?
        `).get(nick);
        return row?.balance ?? 0;
    }

    add_hit(shooter, target, distance, position = null, reward = 0) {
        const insert = prepare_cached(`
            INSERT INTO snowball_hits
            (shooter, target, distance, x, y, z, date_time, reward)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `);

        insert.run([
            shooter,
            target,
            distance,
            position?.x ?? null,
            position?.y ?? null,
            position?.z ?? null,
            Date.now(),
            reward
        ]);
    }

    get_hits({
        shooter,
        target,
        from_date,
        to_date,
        limit = 100
    } = {}) {
        const conditions = [];
        const params = [];

        if (shooter) {
            conditions.push("shooter = ?");
            params.push(shooter);
        }
        if (target) {
            conditions.push("target = ?");
            params.push(target);
        }
        if (from_date) {
            conditions.push("date_time >= ?");
            params.push(from_date);
        }
        if (to_date) {
            conditions.push("date_time <= ?");
            params.push(to_date);
        }

        const where = conditions.length
            ? "WHERE " + conditions.join(" AND ")
            : "";

        const query = `
            SELECT shooter, target, distance, x, y, z, date_time
            FROM snowball_hits
            ${where}
            ORDER BY date_time DESC
            LIMIT ?
        `;

        return prepare_cached(query).all([...params, limit]);
    }

    get_hits_count(shooter, target) {
        const row = prepare_cached(`
            SELECT COUNT(*) as cnt
            FROM snowball_hits
            WHERE shooter = ?
            AND target = ?
        `).get([shooter, target]);

        return row.cnt;
    }

    get_total_earned(nick) {
        const row = prepare_cached(`
            SELECT COALESCE(SUM(reward), 0) as total
            FROM snowball_hits
            WHERE shooter = ?
        `).get([nick]);

        return row.total;
    }

    get_player_stats(nick) {
        return {
            hits_done: prepare_cached(`
                SELECT COUNT(*) as cnt
                FROM snowball_hits
                WHERE shooter = ?
            `).get(nick).cnt,

            hits_taken: prepare_cached(`
                SELECT COUNT(*) as cnt
                FROM snowball_hits
                WHERE target = ?
            `).get([nick]).cnt
        };
    }

    get_top_targets(shooter, limit = 5) {
        return prepare_cached(`
            SELECT target, COUNT(*) as hits
            FROM snowball_hits
            WHERE shooter = ?
            GROUP BY target
            ORDER BY hits DESC
            LIMIT ?
        `).all([shooter, limit]);
    }

    get_top_players(limit = 100) {
        return prepare_cached(`
            SELECT shooter, SUM(reward) as total
            FROM snowball_hits
            GROUP BY shooter
            ORDER BY total DESC, shooter ASC
            LIMIT ?
        `).all([limit]);
    }

    estimateSnowballStartPos(entity) {
        const pos = entity.position;
        const vel = entity.velocity ?? new Vec3(0, 0, 0);

        const dt = 0.05;

        return pos.minus(vel.scaled(dt));
    }

    calculate_snowball_reward({
        hits_count,
        distance,
        target_velocity,
    }) {
        const hitsMultiplier = Math.max(
            this.SNOWBALL_REWARD_CONFIG.hits.min_multiplier,
            Math.min(
                this.SNOWBALL_REWARD_CONFIG.hits.max_multiplier,
                this.SNOWBALL_REWARD_CONFIG.hits.max_multiplier / Math.pow(hits_count + 1, 1 / this.SNOWBALL_REWARD_CONFIG.hits.softness)
            )
        );

        const clampedDistance = Math.min(distance, this.SNOWBALL_REWARD_CONFIG.distance.max_distance);
        const distanceFactor = clampedDistance / this.SNOWBALL_REWARD_CONFIG.distance.max_distance;
        const distanceMultiplier = 1 + distanceFactor * this.SNOWBALL_REWARD_CONFIG.distance.multiplier;

        let speed;
        if (typeof target_velocity === "number") {
            speed = target_velocity;
        } else {
            speed = Math.sqrt(
                target_velocity.x ** 2 +
                target_velocity.y ** 2 +
                target_velocity.z ** 2
            );
        }

        const clampedSpeed = Math.min(speed, this.SNOWBALL_REWARD_CONFIG.velocity.max_speed);
        const speedFactor = clampedSpeed / this.SNOWBALL_REWARD_CONFIG.velocity.max_speed;
        const velocityMultiplier = 1 + speedFactor * this.SNOWBALL_REWARD_CONFIG.velocity.multiplier;

        const reward =
            this.SNOWBALL_REWARD_CONFIG.base_reward *
            hitsMultiplier *
            distanceMultiplier *
            velocityMultiplier;

        return Math.round(reward);
    }

    send_reward(nick, amount, phrase) {
        this.subtract_balance(nick, amount)
        this.push_payout(nick, amount, phrase)
    }

    push_payout(nick, amount, phrase) {
        if (!phrase) {
            phrase = random_choice(phrases["auto_send_reward"])
        }
        console.log(`Игрок ${nick} получил ${amount}$ с причиной: ${phrase}`)
        this.actions.push({
            type: "survings",
            content:{
                nick: nick,
                amount: amount,
                reason: phrase
            }
        })
    }

    start_events() {
        bot.on('entitySpawn', (entity) => {
            try {
                if (entity.name === "snowball") {
                    if (!this.is_active()) {return;}

                    const startPointPos = this.estimateSnowballStartPos(entity);

                    const shooter_and_dist = this.ModuleManager.call_module("entities").get_players_and_distance(
                        bot,
                        startPointPos,
                        2.0,
                        true
                    )[0];

                    let shooter;
                    if (shooter_and_dist) {
                        shooter = shooter_and_dist[0]
                    } else {
                        return;
                    }

                    this.snowballs.set(entity.id, {
                        entity,
                        startPointPos,
                        lastServerPos: entity.position.clone(),
                        velocity: entity.velocity?.clone() ?? new Vec3(0, 0, 0),
                        lastUpdate: Date.now(),
                        predictedPos: entity.position.clone(),
                        shooter
                    });
                }
            } catch (error) {
                console.log(error);
            }
        });

        bot.on('entityGone', (e) => {
            try {
                if (!this.is_active()) {return;}

                const data = this.snowballs.get(e.id)
                if (!data || !data.lastPos) {return}

                const ticks = Math.min(
                    Math.round((Date.now() - data.lastUpdate) / 50),
                    20
                )

                let pos = data.lastPos.clone()
                let vel = data.velocity.clone()

                for (let i = 0; i < ticks; i++) {
                    vel.y -= 0.03
                    vel = vel.scaled(0.99)
                    pos = pos.plus(vel)
                }

                const near_player = this.ModuleManager.call_module("entities").get_players_and_distance(bot, pos, 2, false)[0]

                if (near_player) {
                    const target_nick = near_player[0]
                    const target_player = bot.players[target_nick]

                    const distance = data.startPointPos.distanceTo(pos)
                    const delta_position = pos.minus(data.startPointPos)

                    const payout = this.record_hit(
                        data.shooter,
                        target_nick,
                        distance,
                        delta_position,
                        target_player.entity.velocity
                    )
                    if (payout) {
                        this.push_payout(data.shooter, payout)
                    }
                }
            } catch (error) {
                console.log(error)
            } finally {
                this.snowballs.delete(e.id)
            }
        })

        bot.on('entityMoved', (entity) => {
            const data = this.snowballs.get(entity.id)
            if (!data) {return}

            data.lastPos = entity.position.clone()
            data.velocity = entity.velocity.clone()
            data.lastUpdate = Date.now()
        })
    }

    // ---------- Команды ----------

    get_info_text(topic) {
        const reward_config = this.SNOWBALL_REWARD_CONFIG
        let text;

        if (topic === "reward") {
            const max_reward = this.calculate_snowball_reward({
                hits_count: 0,
                distance: reward_config.distance.max_distance,
                target_velocity: reward_config.velocity.max_speed
            })
            text = `Награда больше за дальний бросок (до ${reward_config.distance.max_distance} м), за движущуюся цель и за игрока, в которого попадаете впервые: чем чаще бьёте одного, тем меньше. Максимум ${max_reward}$ за снежок.`

        } else if (topic === "withdraw") {
            text = `Вывод: вручную командой cmd snowballs get (от ${this.MANUAL_WITHDRAW_MIN}$) или автоматически от ${this.AUTO_WITHDRAW_THRESHOLD}$. Автовывод по умолчанию включён: cmd snowballs auto on/off`

        } else if (topic === "cmds") {
            text = "Команды: cmd snowballs balance (ваши суммы), stats (ваши попадания), list (последние попадания), top (лидеры), get (вывод денег), auto (автовывод), info [reward|withdraw|cmds]"

        } else {
            const period = this.end_ts === undefined
                ? `Старт: ${format_date(this.start_ts)}.`
                : `Старт: ${format_date(this.start_ts)}, конец: ${format_date(this.end_ts)}.`
            text = `Конкурс снежков: за попадание снежком в игрока вы получаете деньги на баланс. ${period} Подробнее: cmd snowballs info reward|withdraw|cmds`
        }
        return this.limit_message(text)
    }

    process_auto(sender, action) {
        let answ;
        if (action === "on") {
            this.set_auto_withdraw(sender, true)
            answ = `Автовывод включён: деньги будут отправляться при балансе от ${this.AUTO_WITHDRAW_THRESHOLD}$`

        } else if (action === "off") {
            this.set_auto_withdraw(sender, false)
            answ = `Автовывод выключен. Деньги копятся на балансе, вывести можно командой cmd snowballs get (от ${this.MANUAL_WITHDRAW_MIN}$)`

        } else {
            const state = this.is_auto_withdraw_enabled(sender) ? "включён" : "выключен"
            answ = `Автовывод ${state} (порог ${this.AUTO_WITHDRAW_THRESHOLD}$)`
        }
        return this.limit_message(answ)
    }

    _process(sender, args) {
        let answ;

        if (args[0].name === "info") {
            return this.get_info_text(args[1]?.name)

        } else if (args[0].name === "auto") {
            return this.process_auto(sender, args[1]?.name)
        }

        if (!this.is_started()) {
            return this.limit_message(`Конкурс снежков начнётся ${format_date(this.start_ts)}. До старта попадания не засчитываются`)
        }

        if (args[0].name === "stats") {
            const stats = this.get_player_stats(sender)
            answ = `Снежков, достигшних цели: ${stats.hits_done}. Пойманных снежков: ${stats.hits_taken}`

        } else if (args[0].name === "list") {
            const num_page = args[1].value

            const hits = this.get_hits({ limit: 50 });

            const hits_text = hits.map(h => {
                return [`${h.shooter} → ${h.target}`, `${h.distance.toFixed(1)}м`]
            })
            const split_into_pages = this.ModuleManager.call_module("text").stats_split_into_pages(hits_text, 5, num_page, "Последние попадания: ")

            answ = split_into_pages["answ"]

        } else if (args[0].name === "top") {
            const num_page = args[1].value

            const leaders = this.get_top_players(100).map(row => [row.shooter, `${row.total}$`])
            if (leaders.length === 0) {
                answ = "Пока нет ни одного попадания"
            } else {
                answ = this.ModuleManager.call_module("text").stats_split_into_pages(leaders, 5, num_page, "Лидеры по сумме: ")["answ"]
            }

        } else if (args[0].name === "balance") {
            const balance = this.get_balance(sender)
            answ = `Доступно для вывода: ${balance}$. Всего заработано в конкурсе: ${this.get_total_earned(sender)}$`

        } else if (args[0].name === "get") {
            const balance = this.get_balance(sender)
            if (balance >= this.MANUAL_WITHDRAW_MIN) {
                this.send_reward(sender, balance, "Ваша награда")
            } else {
                answ = `Вывод средств доступен от ${this.MANUAL_WITHDRAW_MIN}$. У Вас есть только ${balance}`
            }
        }
        if (answ) {
            return {
                message: answ,
                use_antiflood: true
            }
        }
    }
}

module.exports = SnowballsModule