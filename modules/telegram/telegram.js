const ConfigParser = require("configparser");
const TelegramBot = require("node-telegram-bot-api");
const path = require("path")
const sqlite = require("better-sqlite3");
const fs = require("fs/promises");
const os = require("os");
const { execFile } = require("child_process");
const { promisify } = require("util");
const execFileAsync = promisify(execFile);

const MAX_GIF_SOURCE_BYTES = 5 * 1024 * 1024; // больше не конвертируем

const { ModuleManager, CommandManager } = require(path.join(__dirname, "module_manager.js"))
const { BaseModule } = require(path.join(__dirname, "..", "base.js"))
const bus = require(path.join(BASE_DIR, "event_bus.js"))
const { createUsersProxy } = require(path.join(__dirname, "manage_db.js"))


const MODULE_NAME = "telegram"
const INTERVAL_CHECK_ACTIONS = 10

const config = new ConfigParser();
config.read(path.join(__dirname, "config.ini"))

const global_config = new ConfigParser();
global_config.read(path.join(BASE_DIR, "txt", "config.ini"))

// const player_settings_object = new ConfigParser();
// player_settings_object.read(path.join(__dirname, "player_settings.ini"))


const logs_db = new sqlite(path.join(__dirname, "logs.db"));
const users_db = new sqlite(path.join(__dirname, "users.db"))

class TelegramModule extends BaseModule {
	constructor () {
		super(MODULE_NAME, undefined, undefined, INTERVAL_CHECK_ACTIONS)

		bus.on("modules_load", () => {
			ModuleManager.load_modules(
				ModuleManager.find_modules(
					path.join(__dirname, "cmds")
				),
				this
			)
			this.start()
		});

		this._ffmpeg_queue = Promise.resolve()

		this.config = config
		this.developer_tg_username = config.get("VARIABLES", "developer_tg_username")
		this.base_server_commands = JSON.parse(config.get("VARIABLES", "base_server_cmds"))

		this.imgbb_api_key = global_config.get("VARIABLES", "ImageBB_API_KEY")

		this.player_settings = createUsersProxy(users_db)

		Object.keys(this.player_settings).forEach(tg_id => {
			if (!this.player_settings[tg_id]["notify_aliases"]) {
				this.player_settings[tg_id]["notify_aliases"] = [this.player_settings[tg_id]["show_nick"]]
			}
		})

		this.access_cmds = {} // Ключ - айди, значение - список доступных серверных команд
		for (const tg_id in this.player_settings) {
			this.access_cmds[tg_id] = this.base_server_commands
		}

		this.access_lvls = this.generateAccessLvls(this.player_settings) // JSON.parse(config.get("VARIABLES", "access_lvls"))
		Object.keys(this.player_settings).forEach(tg_chat_id => {
			if (!this.player_settings[tg_chat_id].is_senior) return;
			Object.keys(this.access_lvls).forEach(cmd_name => {
					this.access_lvls[cmd_name].at(-1).push(tg_chat_id) // У seniors высший уровень доступа ко всем командам
				})
		})

		this.tg = new TelegramBot(config.get("VARIABLES", "tg_key"), {
		  polling: {
		    interval: 300,
		    autoStart: true
		  }
		});
	}

	async download_tg_file(file_id) {
		const file_url = await this.tg.getFileLink(file_id);
		const response = await fetch(file_url);
		if (!response.ok) throw new Error(`Не удалось скачать файл из TG: ${response.status}`);
		return Buffer.from(await response.arrayBuffer());
	}

	mp4_to_gif(buffer) {
		const job = async () => {
			const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tg_gif_"));
			const input = path.join(dir, "in.mp4");
			const output = path.join(dir, "out.gif");
			try {
				await fs.writeFile(input, buffer);
				await execFileAsync("ffmpeg", [
					"-y", "-i", input,
					"-t", "10",
					"-vf", "fps=12,scale='min(360,iw)':-2:flags=lanczos,split[a][b];[a]palettegen[p];[b][p]paletteuse",
					"-loop", "0",
					output
				], { timeout: 20000 });
				return await fs.readFile(output);
			} finally {
				await fs.rm(dir, { recursive: true, force: true });
			}
		};
		// строго по одному, даже если предыдущий упал
		const result = this._ffmpeg_queue.then(job, job);
		this._ffmpeg_queue = result.catch(() => {});
		return result;
	}

	// prepare() возвращает Buffer или null (null = тип не поддерживается, игнорируем)
	async process_media_message(msg, prepare) {
		try {
			const buffer = await prepare();
			if (!buffer) return;

			const full_name = msg.chat.first_name + " " + msg.chat.last_name
			const url = await this.uploadImageToImgBB(buffer);

			this.log_tg_messages("accept", msg.chat.id, url, full_name, msg.chat.username, msg, msg.message_id)
			this.tg_message_processing(msg.chat.id, url, msg)
		} catch (err) {
			console.error(err);
		}
	}

	async uploadImageToImgBB(buffer) {
	    const form = new FormData();
	    form.append("image", new Blob([buffer]));

	    const response = await fetch(
	        `https://api.imgbb.com/1/upload?key=${this.imgbb_api_key}`,
	        {
	            method: "POST",
	            body: form
	        }
	    );

	    const result = await response.json();

	    if (!result.success) {
	        throw new Error(result.error?.message || "ImgBB upload failed");
	    }

	    return result.data.url;
	}

	start() {
		this.tg.on("callback_query", query => {
			console.log("GLOBAL callback_query:", query.data);
			const tg_id = query.from.id
			const player_settings = this.player_settings[tg_id]

			const data = query.data
			const [action, id, page] = data.split(":")


			bus.emit(
				"callback_query",
				{
					query
				}
			)
			// if (!player_settings.is_senior && !player_settings.is_master) return;

			// this.actions.push({
			// 	type: "module_request",
			// 	module_recipient: "цитата",
			// 	module_sender: this.module_name,
			// 	content: {
			// 		type: "request",
			// 		tg_id,
			// 		cmd: "quote",
			// 		args: [
			// 			id,
			// 			page
			// 		]
			// 	}
			// })
		})
		console.log("Telegram started")
		this.tg.on("text", msg => {
			const full_name = msg.chat.first_name + " " + msg.chat.last_name
			this.log_tg_messages("accept", msg.chat.id, msg.text, full_name, msg.chat.username, msg, msg.message_id)
			this.tg_message_processing(msg.chat.id, msg.text, msg)
			
		})
		this.tg.on("photo", msg => this.process_media_message(msg, () => {
			const photo = msg.photo[msg.photo.length - 1];
			return this.download_tg_file(photo.file_id);
		}));

		this.tg.on("sticker", msg => this.process_media_message(msg, async () => {
			const s = msg.sticker;
			if (s.is_animated || s.is_video) return null; // .tgs / .webm не поддерживаются
			return this.download_tg_file(s.file_id);
		}));

		this.tg.on("animation", msg => this.process_media_message(msg, async () => {
			const a = msg.animation;
			if (a.file_size && a.file_size > MAX_GIF_SOURCE_BYTES) return null;
			const buffer = await this.download_tg_file(a.file_id);
			return a.mime_type === "image/gif" ? buffer : await this.mp4_to_gif(buffer);
		}));
	}

	generateAccessLvls(player_settings) {
	    const access_lvls = {};

	    for (const [tg_id, settings] of Object.entries(player_settings)) {
	        for (const [cmd_name, lvl] of Object.entries(settings.access_lvls)) {

	            // Создаём массив уровней, если команды ещё нет
	            if (!access_lvls[cmd_name]) {
	                access_lvls[cmd_name] = [];
	            }

	            // Создаём массив для данного уровня
	            if (!access_lvls[cmd_name][lvl]) {
	                access_lvls[cmd_name][lvl] = [];
	            }

	            access_lvls[cmd_name][lvl].push(Number(tg_id));
	        }
	    }


	    // Заполняем пропущенные уровни пустыми массивами
	    for (const levels of Object.values(access_lvls)) {
	        for (let i = 0; i < levels.length; i++) {
	            if (!levels[i]) {
	                levels[i] = [];
	            }
	        }
	    }

	    return access_lvls;
	}

	escapeMarkdownV2(text) {
	  return text.replace(/([\\_*[\]()~`>#+\-=|{}.!])/g, '\\$1');
	}

	prepare_broadcast_message(text) {
	  // 1. переносы строк
	  text = text.replace(/\\n/g, '\n');

	  // 2. escape слэша
	  text = text.replace(/\\/g, '\\\\');

	  // 3. _ и *: если не окружены пробелами -> экранируем
	  text = text.replace(/(?<=\S)(_+)(?=\S)/g, (m) =>
	    m.replace(/_/g, '\\_')
	  );

	  text = text.replace(/(?<=\S)(\*+)(?=\S)/g, (m) =>
	    m.replace(/\*/g, '\\*')
	  );

	  // 4. остальные символы
	  text = text.replace(/([[\]()~`>#+\-=|{}.!])/g, '\\$1');

	  return text;
	}
	resolve_server_nick(server_nick) {
		const matched_map = Object.entries(this.player_settings)
			.filter(
				([tg_id, settings]) => settings.server_nick === server_nick
			)[0]
		if (matched_map) {
			return matched_map[0]
		}
	}

	async send_message_tg(
		tg_id,
		message,
		keyboard,
		is_document = false,
		parse_mode = null,
		server_parsed_data
	) {
		const db_message_id = this.log_tg_messages("send", tg_id, message, undefined, undefined, undefined, undefined, server_parsed_data)
		const parameters = {}
		if (parse_mode !== null) {
			parameters.parse_mode = parse_mode
			message = message.replaceAll("\\n", "\n")
		}
		if (keyboard) {
			parameters.reply_markup = keyboard
		}

		let telegram_message;
		try {
			if (is_document) {
				telegram_message = await this.tg.sendDocument(tg_id, message)
			} else {
				telegram_message = await this.tg.sendMessage(
					tg_id,
					message.slice(0, 4096),
					parameters
				)
			}
			this.update_tg_message_id(tg_id, db_message_id, telegram_message.message_id)
		} catch (error) {
		    if (
		        error.response?.body?.error_code === 403 &&
		        error.response?.body?.description === "Forbidden: bot was blocked by the user"
		    ) {
		        // Пользователь заблокировал бота — игнорируем
		        return;
		    } else if (
		    	error.response?.body?.error_code === 400
	    	) {
		    	console.log("Чат не найден:", tg_id)
		    	// return;
	    	}

	    	this.actions.push({
                type: "error",
                content: {
                    date_time: new Date(),
                    module_name: this.module_name,
                    error: error,
                    args: []
                }
            })
		}
	}

	async edit_message_tg(
		tg_id,
		message_id,
		message,
		keyboard,
		parse_mode = null
	) {
		const parameters = {
			chat_id: tg_id,
			message_id: message_id
		}
		if (parse_mode !== null) {
			parameters.parse_mode = parse_mode
			message = message.replaceAll("\\n", "\n")
		}
		if (keyboard !== undefined) {
			parameters.reply_markup = keyboard
		}
 
		try {
			await this.tg.editMessageText(message.slice(0, 4096), parameters)
		} catch (error) {
			if (error.response?.body?.error_code === 400) {
				// Сообщение не изменилось или больше не существует - игнорируем
				return;
			}
 
			this.actions.push({
				type: "error",
				content: {
					date_time: new Date(),
					module_name: this.module_name,
					error: error,
					args: []
				}
			})
		}
	}


	async broadcast_messages(module_obj, recipients, message, prefix, delay_ms = 50) {
	    if (!Array.isArray(recipients)) {
	        return {
	            sent: 0,
	            failed: 0,
	            errors: []
	        }
	    }

	    let sent = 0
	    let failed = 0
	    const errors = []

	    prefix = this.escapeMarkdownV2(`[${prefix}]`)
	    message = this.prepare_broadcast_message(message)
	    message = `${prefix}\n\n${message}`

	    for (let i = 0; i < recipients.length; i++) {
	        const tg_id = recipients[i]

	        try {
	            await this.send_message_tg(tg_id, message, undefined, false, 'MarkdownV2')
	            sent++
	        } catch (err) {
	            failed++
	            errors.push({
	                tg_id,
	                error: err
	            })
	        }

	        // анти-флуд задержка
	        if (i !== recipients.length - 1 && delay_ms > 0) {
	            await new Promise(res => setTimeout(res, delay_ms))
	        }
	    }

	    return {
	        sent,
	        failed,
	        errors
	    }
	}


	log_tg_messages(
		type_message,
		tg_id,
		message,
		full_name,
		username,
		message_obj,
		telegram_message_id,
		parsed_data
	) {
	    tg_id = Number(tg_id)
	    if (!tg_id) {return}
	    username = username ?? "unknown"

	    const tableName = `dialogue_${tg_id}`

	    const check_exists_user = logs_db.prepare(`
	        SELECT 1 FROM users WHERE tg_id = ?
	    `)

	    // всегда гарантируем таблицу
	    const createTable = logs_db.prepare(`
	        CREATE TABLE IF NOT EXISTS "${tableName}" (
	            ID INTEGER PRIMARY KEY AUTOINCREMENT,
	            date_time TEXT NOT NULL,
	            type_message TEXT NOT NULL,
	            message TEXT NOT NULL,
	    		message_obj TEXT DEFAULT '{}',
	    		telegram_message_id INTEGER UNIQUE,
	    		parsed_data
	        )
	    `)
	    createTable.run()

	    if (!check_exists_user.get(tg_id)) {
	        const insertUser = logs_db.prepare(`
	            INSERT INTO users (tg_id, tg_username)
	            VALUES (?, ?)
	        `)
	        insertUser.run(tg_id, username)
	    }

	    const insertMessage = logs_db.prepare(`
	        INSERT INTO "${tableName}" (date_time, type_message, message, message_obj, telegram_message_id, parsed_data)
	        VALUES (?, ?, ?, ?, ?, ?)
	    `)

	    const result = insertMessage.run(
	    	this.ModuleManager.call_module("text").date_to_text(new Date()),
	    	type_message,
	    	message,
	    	JSON.stringify(message_obj),
	    	telegram_message_id,
	    	JSON.stringify(parsed_data)
    	)
    	return result.lastInsertRowid;
	}

	update_tg_message_id(tg_id, id, message_id) {
	    const tableName = `dialogue_${tg_id}`;

	    logs_db.prepare(`
	        UPDATE "${tableName}"
	        SET telegram_message_id = ?
	        WHERE ID = ?
	    `).run(message_id, id);
	}

	get_tg_message(tg_id, options = {}) {
	    tg_id = Number(tg_id);

	    if (!tg_id) return null;

	    const tableName = `dialogue_${tg_id}`;

	    if (options.last) {
	        return logs_db.prepare(`
	            SELECT *
	            FROM "${tableName}"
	            ORDER BY ID DESC
	            LIMIT 1
	        `).get() ?? null;
	    }

	    if (!options.message_id) {
	        return null;
	    }

	    return logs_db.prepare(`
	        SELECT *
	        FROM "${tableName}"
	        WHERE telegram_message_id = ?
	        LIMIT 1
	    `).get(options.message_id) ?? null;
	}


	tg_message_processing(tg_id, message, msg_obj) {
		let answ;
		let server_cmd;
		const settings = this.player_settings[tg_id]
		let can_use_bot = true;
		if (settings) {
			if (!settings.server_nick && !message.startsWith("/server account")) {
				can_use_bot = false;
				answ = "Чтобы пользоваться ботом, привяжите серверный аккаунт. Подробности в команде /server account"
			}
		}
		if (can_use_bot) {
			if (message[0] === "/") {
				let cmd = message.split(/\s+/)[0].replace("/", "")
				let args = message.split(/\s+/).slice(1)
				console.log("Команда", cmd, "Аргументы", args)
				const module_name = ModuleManager.get_module_name(cmd)
				if (module_name) {
					ModuleManager.modules[module_name].cmd_processing(tg_id, args, cmd, msg_obj)
				
				} else if (
					CommandManager._findKey(
						ModuleManager.modules["server"].structure,
						cmd
					)
				) {
					args = [cmd].concat(args)
					cmd = "server"
					ModuleManager.modules["server"].cmd_processing(tg_id, args, cmd, msg_obj)

				} else if (
					CommandManager._findKey(
						ModuleManager.modules["server_chat"].structure,
						cmd
					)
				) {
					args = [cmd].concat(args)
					cmd = "server_chat"
					ModuleManager.modules["server_chat"].cmd_processing(tg_id, args, cmd, msg_obj)

				} else if (this.player_settings[tg_id].is_senior || this.player_settings[tg_id].is_master || (this.access_cmds[tg_id] && this.access_cmds[tg_id].includes(cmd))) {
	                    server_cmd = "/" + cmd + " " + args.join(" ")

	            } else {
					answ = `Команды ${cmd} не существует`
				}
			} else if (message.toLowerCase().includes("cmd")) {
				const args = message.split(" ").slice(1)
				if (this.player_settings[tg_id].is_senior && args.length > 0 && args[0] === "js") {
					if (args[1]) {
				 		this.actions.push({
				 			type: "js",
				 			module_name: this.module_name,
				 			content: {
				 				tg_id,
				 				js: args.slice(1).join(" ")
					 		}
						})
					}
				} else if (this.player_settings[tg_id]) {
					const server_nick = this.player_settings[tg_id]["server_nick"]
					this.ModuleManager.call_module("command_handler").handle(server_nick, { message, type_chat: "tg" })
				}
			} else if (this.player_settings[tg_id]) {
				bus.emit(
					"telegram_authorized_message",
					{
						tg_id,
						message,
						msg_obj
					}
				)
			} else {
				answ = `Я - ТГ-часть anon_bot'a. Чтобы общаться со мной, используй следующий синтаксис: '/{команда} [аргументы]'. Все права на команды выдаются лично @${this.developer_tg_username}`
			}
		}

		if (server_cmd) {
			this.actions.push({
					type: "cmd",
					content: {
						module_sender: this.module_name,
						cmd: server_cmd,
						identifier: tg_id
					}
				})
		}
		console.log([tg_id, answ])
		if (!answ) {return;}
		this.send_message_tg(tg_id, answ)
	}

	server_answ_processing(wait_cmd, server_answ, values, identifier, is_confirmed) {
		if (is_confirmed) {
			this.send_message_tg(identifier, `Ответ сервера на команду '${wait_cmd}':\n\n${server_answ}`)

		} else {
			if (this.player_settings[identifier].is_senior || this.player_settings[identifier].is_master) {
				this.send_message_tg(identifier, `Неподтверждённый ответ сервера на команду '${wait_cmd}':\n\n${server_answ}`)
			} else {
				this.send_message_tg(identifier, `Ответ от сервера на команду ${wait_cmd} не был получен. Повторите попытку`)
			}
		}
	}

	send_processing_quotes_message(tg_id, prepared_quotes, _last_quote_id) {
		if (prepared_quotes.length !== 0) {
			
			this.send_message_tg(tg_id, "Выберите, что сделать со ")
		}
	}

	module_dialogue(module_recipient, module_sender, json_cmd) {
		if (json_cmd.prepared_quotes && json_cmd.prepared_quotes.length !== 0) {

			const last_prepared_quote_id = json_cmd.old_data.prepared_quote_id
			const tg_id = json_cmd.old_data.tg_id
			const prepared_quotes = json_cmd.prepared_quotes
			this.send_processing_quotes_message(tg_id, prepared_quotes, last_prepared_quote_id)
		} else {
			let tg_id;
			if (json_cmd.type === "answ") {
				tg_id = json_cmd.old_data.tg_id
			} else if (json_cmd.type === "request") {
				tg_id = json_cmd.tg_id
			}

			if (tg_id) {
				let message;
				if (json_cmd.name === "execute_js") {
					if (json_cmd.is_ok) {
						message = "Команда успешно выполнена"
					} else {
						message = `Во время выполнения возникла ошибка:\n${json_cmd.message_error}`
					}
				} else {
					message = json_cmd.message
				}
				if (message) {
					if (json_cmd.type_content === "message") {
						this.send_message_tg(tg_id, message, json_cmd.keyboard)
					}
					 else if (json_cmd.type_content === "file") {
						this.tg.sendDocument(tg_id, message)
					}
				}
			}
		}
	}

	jsonToConfigParser(jsonData) {
	    const config = new ConfigParser();
	    
	    // Проходим по всем секциям JSON
	    Object.entries(jsonData).forEach(([section, values]) => {
	        config.addSection(section);
	        
	        // Добавляем все ключи секции
	        Object.entries(values).forEach(([key, value]) => {
	            // Преобразуем массивы и объекты в строки при необходимости
	            const stringValue = typeof value === "object" 
	                ? JSON.stringify(value) 
	                : String(value);
	            config.set(section, key, stringValue);
	        });
	    });
	    
	    return config;
	}
}


module.exports = TelegramModule
