const path = require("path");
const ConfigParser = require('configparser');


class ChatSchema {
  constructor(nickname_reg, message_reg) {
    this.STAFF_RANKS = [
      "Модератор",
      "Мл. Модератор",
      "Строитель",
      "Гл. Строитель",
      "Администратор",
      "Мл. Админ",
      "☬"
    ]

    this.patterns = {
      me_send:  new RegExp(String.raw`^\[${nickname_reg} -> Мне\] ${message_reg}`),
      i_send:   new RegExp(String.raw`^\[Я -> ${nickname_reg}\] ${message_reg}`),

      // [тип] стафф-звание [звание] ник: сообщение
      standard: new RegExp(
        String.raw`^(?:\[([^\]]+)\]|([^\s«]+)«) ` +                        // m[1] тип чата
        String.raw`(?:(${this.STAFF_RANKS.join("|")}) )?` + // m[3] стафф-звание
        String.raw`(?:\[([^\]]+)\] )?` +                    // m[4] игровое звание
        String.raw`${nickname_reg}: ` +                     // m[5] ник
        String.raw`${message_reg}`                          // m[6] сообщение
      )
    }

    this.CLAN_CHATS = ["ЛК", "ГЛ"]
    this.KNOWN_CHATS = ["Пати-чат", "ЛК", "ГЛ", "Друзья"]
  }

  parse(
    raw_message,
    me_send_pattern=this.patterns.me_send,
    i_send_pattern=this.patterns.i_send,
    standard_pattern=this.patterns.standard
  ) {
    let m;
    m = raw_message.match(me_send_pattern)
    if (m) {return { type_chat: "Приват", sender: m[1], recipient: bot_username, message: m[2] }}

    m = raw_message.match(i_send_pattern)
    if (m) {return { type_chat: "Приват", sender: bot_username, recipient: m[1], message: m[2] }}

    m = raw_message.match(standard_pattern)
    if (m) {
      const raw_type  = m[1] || m[2]
      const TYPE_MAP  = { "Друзьям": "Друзья" }
      const type_chat = TYPE_MAP[raw_type]
                     ?? (this.KNOWN_CHATS.includes(raw_type) ? raw_type : "Клан-чат")
      const has_clan  = this.CLAN_CHATS.includes(type_chat)
      return {
        type_chat,
        clan:    null,
        staff:   m[3] ?? null,
        rank:    has_clan ? (m[4] ?? null) : null,
        sender:  m[5],
        message: m[6]
      }
    }
    return null
  }

  search(messages, filters) {
    return messages
      .map(raw => ({ raw, parsed: this.parse(raw) }))
      .filter(({ parsed }) =>
        parsed && Object.entries(filters).every(([k, v]) => parsed[k] === v)
      )
  }
}

class ColorManager {
  constructor() {
    this.COLORS = {
      BLACK: "0",
      DARK_BLUE: "1",
      DARK_GREEN: "2",
      DARK_AQUA: "3",
      DARK_RED: "4",
      DARK_PURPLE: "5",
      GOLD: "6",
      GRAY: "7",
      DARK_GRAY: "8",
      BLUE: "9",
      GREEN: "a",
      AQUA: "b",
      RED: "c",
      LIGHT_PURPLE: "d",
      YELLOW: "e",
      WHITE: "f"
    }

    this.FORMATS = {
      MAGIC: "k",
      BOLD: "l",
      STRIKETHROUGH: "m",
      UNDERLINE: "n",
      ITALIC: "o",
      RESET: "r"
    }

  }

  paint(text, color) {
    return `&${this.COLORS[color]}${text}&r`
  }

  reset(text) {
    const format_keys = Object.values(this.COLORS).concat(Object.values(this.FORMATS))
    const format_regex = new RegExp(`&(?:${format_keys.join("|")})`, "ig")
    return text.replaceAll(format_regex, "")
  }

}


const config = new ConfigParser();
config.read(path.join(BASE_DIR, "txt", "config.ini"))

const bot_username = config.get("VARIABLES", "active_nick");

const reg_bal_survings = new RegExp(String.raw`^Ваш баланс сурвингов: \$([0-9,]{1,10}\.[0-9]{0,2})`)
const reg_bal_TCA = new RegExp(String.raw`^Баланс баллов TCA: ([0-9]{1,5})`)

const reg_nickname = String.raw`([А-яA-Za-z0-9~!@#$^*\-_=+ёЁ]{1,16})`;
const reg_full_nickname = new RegExp(`^${reg_nickname}$`);
const reg_message = String.raw`(.{1,256})`;
const reg_me_send = new RegExp(`^\\[${reg_nickname} -> Мне\\] ${reg_message}`)
const reg_i_send = new RegExp(`^\\[Я -> ${reg_nickname}\\] ${reg_message}`)

const chatSchema = new ChatSchema(reg_nickname, reg_message)

const Color = new ColorManager()

const reg_bal_log = new RegExp(
  "Лог последних операций с сурвингами:\n" +
  `- (\\d{2}\\.\\d{2}\\.\\d{4}) (\\d{2}:\\d{2}:\\d{2}) (.*) \\((?:(?:От игрока)|(?:Игроку)) ${reg_nickname}\\): \\$(\\+|-)([\\d,\\.]*)\\n?`.repeat(10)
)

const reg_friend_add_none = new RegExp(`Неизвестный игрок: ${reg_nickname}`)
const reg_friend_add_success = new RegExp(`\\[Друзья\\] Вы предложили дружбу игроку ${reg_nickname}`)

const reg_friend_accept_fail = new RegExp('Этот игрок не отправлял Вам предложение дружбы')
const reg_friend_accept_success = new RegExp(`\\[Друзья\\] ${reg_nickname} теперь Ваш друг!`)

const reg_friend_deny_fail = new RegExp(`Этот игрок не отправлял Вам предложение дружбы`)
const reg_friend_deny_success = new RegExp(`\\[Друзья\\] Вы отказали в дружбе ${reg_nickname}`)

const reg_friend_remove_fail = new RegExp(`Этот игрок не находится в списке Ваших друзей`)
const reg_friend_remove_success = new RegExp(`\\[Друзья\\] Вы удалили ${reg_nickname} из друзей`)

const reg_friend_list_fail = new RegExp('Эта страница пуста \\(Всего страниц: [0-9]+\\)')
const reg_friend_list_success = new RegExp('-+ Ваши друзья \\[[0-9]+\\] -+\\n' +
    ' \\n' +
    `( ${reg_nickname} \\(((?:Онлайн)|(?:Офлайн))\\)\\. (?:(Местонахождение: .*)|(Был в сети: .*))\\n)+` +
    '\\n' +
    '(?:\\[Клик ⇚\\])?-+\\[[0-9]+\\]-+(?:\\[Клик ⇛\\])?')


const reg_friend_requests_fail = new RegExp('У Вас нет заявок на добавление в друзья')
const reg_friend_requests_success = new RegExp('-+ Запросы в друзья \\[[0-9]+\\] -+\\n' +
    '\\n' +
    `( \\[Принять\\] \\[Отклонить\\] ${reg_nickname}\\n)+` +
    ' \\n' +
    'Кликните здесь, чтобы открыть следующую страницу ->>>\\n' +
    '\\n' +
    '-+\\[[0-9]+\\]-+')


const reg_dis_entity_name_error = new RegExp("Error! The disguise (.*) doesn't exist!")
const reg_dis_success = new RegExp("Now disguised as a (.*)")
const reg_undis_success = new RegExp("You are no longer disguised")

const reg_spawnmob_help = new RegExp(
    `^    \\n` +
    `Справка:\\n` +
    `Команда: \\/SpawnMob <Кол-во> <Моб>\\[:НД\\] \\[Наездник\\[:НД\\]\\.\\.\\.\\]\\n` +
    `Возможные мобы:\\n` +
    `armor_stand, bat, blaze, boat, cave_spider, chest_minecart, chicken, cow, creeper, donkey, elder_guardian, ender_crystal, ender_dragon, enderman, endermite, evocation_illager, furnace_minecart, ghast, giant, guardian, hopper_minecart, horse, husk, illusion_illager, iron_golem, llama, magma_cube, minecart, mooshroom, mule, ocelot, parrot, pig, polar_bear, rabbit, sheep, shulker, silverfish, skeleton, skeleton_horse, slime, snowman, spider, squid, stray, tnt_minecart, vex, villager, vindication_illager, witch, wither, wither_skeleton, wolf, zombie, zombie_horse, zombie_pigman, zombie_villager\\n` +
    `Узнать возможные НД моба можно командой \\/SpawnMob 1 <Моб>: .+\\n` +
    `\\(Поставив пробел между названиями мобов, они будут заспавнены друг на друге\\)$`
);
const reg_spawnmob_region_error = new RegExp(`^Вы можете спавнить мобов только в своём регионе$`)
const reg_spawnmob_rank_error = new RegExp(`^Необходимо иметь звание, как минимум, полковник$`)
const reg_spawnmob_success = new RegExp(`^Вы заспавнили (\\d+) существ.?$`)

const reg_near = new RegExp(`^Окружающие игроки: ((?:(?:${reg_nickname}\\([0-9]{1,4}m\\)(?:, )?)+)|(?:ничего))$`)

const reg_encrypted_ip = String.raw`[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}`;
const reg_lookup = new RegExp(`^ஜ♒+ ${reg_nickname} \\| ${reg_encrypted_ip} ♒+ஜ\n ` +
"Статус: (.*)\n " +
"Звание: (?:\\[([А-яA-z. ]*)\\].*){0,1}\n" +
"(?: Клан:   (.*)\n){0,1}\n " +
"Забанен:   (.*)\n " +
"Имеет мут: (.*)\n\n " +
"Регистрация: (.*) \\(Мск\\)\n " +
"Был в сети:  (.*) \\(Мск\\)\n" +
"(?: (?:Локация|Местонахождение): (.*)\n){0,1} " +
"История: ([0-9]{1,4}) бан.*\n         " +
"([0-9]{1,4}) кик.*\n         " +
"([0-9]{1,4}) мут.*\n         " +
"([0-9]{1,4}) варн.*\n" +
"(?: Последние предупреждения:\n(?:  (.*)\n){0,1}" +
"(?:  (.*)\n){0,1}" +
"(?:  (.*)\n){0,1}){0,1}" +
"ஜ♒+✵♒+ஜ");

const reg_vic_prefix = String.raw`\[Викторина\] `
const reg_vic_anagrams = new RegExp("Расшифруйте первым анаграмму (.*) , чтобы выиграть!")
const reg_vic_fast = new RegExp("Напечатайте первым \"(.*)\", чтобы выиграть!")
const reg_vic_example = new RegExp("Решите первым пример (.*), чтобы выиграть!")
const reg_vic_quest = new RegExp("(.*)")

const reg_vic_question = new RegExp("^\\[Викторина\\] Для ответа используйте команду /Answ <Ответ>\n" +
                  `(?:(?:${reg_vic_prefix}${reg_vic_anagrams})|(?:${reg_vic_prefix}${reg_vic_fast})|(?:${reg_vic_prefix}${reg_vic_example})|(?:${reg_vic_prefix}${reg_vic_quest}))`)

const reg_vic_answ = new RegExp("^[Викторина] Для ответа используйте команду /Answ <Ответ>\n" +
                "[Викторина] Время для ответа закончилось. Правильный ответ: (.*)")

const reg_tryme_info = new RegExp("^\\*{61}\n" + 
String.raw`Всего вопросов: [0-9]*\n` +
String.raw`Ответов: (True|False)\n` +
String.raw`Категория: (Custom|Easy|Normal|Medium|Hard|Default)\n` +
String.raw`Прошло времени до ответа: ([0-9]{1,3}\.[0-9]{1,2}) sec\n` +
String.raw`До следущего вопроса: [0-9]{1,3}\.[0-9]{1,2} sec\n` +
String.raw`Номер вопроса: ([0-9]|none)\n` +
String.raw`Вопрос: (.*)\n` +
"\\*{61}")

const reg_seen = new RegExp(`^${reg_nickname} (Онлайн|Офлайн) в течение ((?:(?:[0-9]* дн\\. )?[0-9]{2}:[0-9]{2}(?::[0-9]{2})?)|(?:[0-9]{1,2} с))\\n` + 
  `Сервер (.*)\\. Координаты: Мир [^ ,.]*, (\\-?[0-9]+), (\\-?[0-9]+), (\\-?[0-9]+)`)

const reg_survings_send = new RegExp(`^\\$([0-9,]*\\.[0-9]*) отправлено игроку ${reg_nickname}`)
const reg_TCA_send = new RegExp(`^Вы перевели ([0-9]*) балл(?:а||ов){1,2} TCA игроку ${reg_nickname}`)

// ===== /tca log =====
// Новый формат:
//   - 06.12.2026 18:44:25 +1 TCA (300 TCA) TCA: herobrin2v -> anon_bot; #bd737e0d-b36b-494b-a812-f4c6c1288190
// Старый формат (может идти в том же логе ниже новых строк):
//   - 25.09.2026 11:57:42 +1 TCA (302 TCA) Передача баллов от игрока RebenokVtankE
//   - ... Передача баллов игроку Nick
//   - ... Обмен баллов ...
const reg_tca_hash = String.raw`[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}`

// Группы:
//  1 дата-время, 2 знак, 3 сумма, 4 баланс после операции,
//  5 отправитель (новый), 6 получатель (новый), 7 хеш (новый),
//  8 направление "от игрока|игроку" (старый), 9 ник (старый)
const reg_log_line = String.raw`- ([0-9]{2}\.[0-9]{2}\.[0-9]{4} [0-9]{2}:[0-9]{2}:[0-9]{2}) ([+\-])([0-9]{1,7}) TCA \(([0-9]{1,7}) TCA\) ` +
  String.raw`(?:` +
    String.raw`TCA: ${reg_nickname} -> ${reg_nickname}; #(${reg_tca_hash})` +
    String.raw`|Передача баллов (от игрока|игроку) ${reg_nickname}` +
    String.raw`|Обмен баллов [^\n]*` +
  String.raw`)`

const reg_tca_log_line = new RegExp(`^${reg_log_line}\\s*$`)

// Заголовок + сколько угодно строк (в логе может быть меньше 15 записей)
const reg_tca_accept = new RegExp(
  `^Лог последних операций с баллами TCA:(?:\\r?\\n${reg_log_line}[ \\t]*)+`
)

function tca_text_to_date(text) {
  const [d, t] = text.split(" ")
  const [dd, mm, yyyy] = d.split(".").map(Number)
  const [h, mi, s] = t.split(":").map(Number)
  return new Date(yyyy, mm - 1, dd, h, mi, s)
}

/**
 * Разбирает ответ /tca log (оба формата) в массив записей (от новых к старым).
 * Возвращает null, если текст не похож на лог TCA.
 *
 * Запись:
 * {
 *   format: "new" | "old" | "exchange",
 *   date: Date, date_text: "06.12.2026 18:44:25",
 *   incoming: boolean,       // "+" — баллы пришли боту
 *   amount: number,          // всегда положительное
 *   balance: number,         // баланс после операции
 *   payer, payee,            // ники (для exchange — null)
 *   hash: string | null      // только у нового формата, в нижнем регистре
 * }
 */
function parse_tca_log(raw) {
  if (typeof raw !== "string" || !reg_tca_accept.test(raw)) return null

  const result = []
  for (const line of raw.split(/\r?\n/).slice(1)) {
    const m = line.trim().match(reg_tca_log_line)
    if (!m) continue

    const [, date_text, sign, amount, balance, new_from, new_to, hash, old_dir, old_nick] = m
    const entry = {
      format: null,
      date: tca_text_to_date(date_text),
      date_text,
      incoming: sign === "+",
      amount: Number(amount),
      balance: Number(balance),
      payer: null,
      payee: null,
      hash: null
    }

    if (hash) {
      entry.format = "new"
      entry.payer = new_from
      entry.payee = new_to
      entry.hash = hash.toLowerCase()
    } else if (old_dir) {
      entry.format = "old"
      if (old_dir === "от игрока") {
        entry.payer = old_nick
        entry.payee = bot_username
      } else {
        entry.payer = bot_username
        entry.payee = old_nick
      }
    } else {
      entry.format = "exchange"
    }

    result.push(entry)
  }
  return result
}

const reg_survings_accept = new RegExp(`^${reg_nickname} отправил Вам \\$([0-9,]*\\.[0-9]*)\n` +
                    "Причина: (.*)")

const reg_warn = new RegExp(`^${reg_nickname} был предупреждён блюстителем ${reg_nickname}\\.\nПричина: (.*)`)
const reg_ban = new RegExp(`^${reg_nickname} был забанен на (.*) блюстителем ${reg_nickname}\\.\nПричина: (.*)`)
const reg_mute = new RegExp(`^Выдан временный мут игроку ${reg_nickname} на (.*) блюстителем ${reg_nickname}\\.\nПричина: (.*)`)
const reg_kick = new RegExp(`^${reg_nickname} был кикнут с сервера блюстителем ${reg_nickname}\\.\nПричина: (.*)`)

const reg_limbo = new RegExp(
  'Вы попали в лимбо, перейти в лобби можно стандартными командами:\\n' +
  '([А-яё -]+: \\/\\w+\\n)+' +
  'Вы телепортированы в лимбо'
)

module.exports = {
  reg_bal_survings,
  reg_bal_TCA,
  reg_bal_log,

  reg_nickname,
  reg_full_nickname,
  reg_message,
  reg_me_send,
  reg_i_send,

  reg_dis_entity_name_error,
  reg_dis_success,
  reg_undis_success,

  reg_friend_add_none,
  reg_friend_add_success,

  reg_friend_accept_fail,
  reg_friend_accept_success,

  reg_friend_deny_fail,
  reg_friend_deny_success,

  reg_friend_remove_fail,
  reg_friend_remove_success,

  reg_friend_list_fail,
  reg_friend_list_success,

  reg_friend_requests_fail,
  reg_friend_requests_success,

  reg_near,

  reg_encrypted_ip,
  reg_lookup,

  reg_vic_anagrams,
  reg_vic_fast,
  reg_vic_example,
  reg_vic_quest,
  reg_vic_question,
  reg_vic_answ,
  reg_tryme_info,
  
  reg_seen,

  reg_survings_send,
  reg_TCA_send,
  reg_log_line,
  reg_tca_log_line,
  reg_tca_hash,
  reg_tca_accept,
  parse_tca_log,
  reg_survings_accept,

  reg_warn,
  reg_ban,
  reg_mute,
  reg_kick,

  reg_spawnmob_help,
  reg_spawnmob_region_error,
  reg_spawnmob_rank_error,
  reg_spawnmob_success,

  reg_limbo,

  chatSchema,

  Color
}