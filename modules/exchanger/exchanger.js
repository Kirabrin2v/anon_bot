const path = require("path");
const ConfigParser = require('configparser');
const { BaseModule } = require(path.join(__dirname, "..", "base.js"))
const bus = require(path.join(BASE_DIR, "event_bus.js"))

const MODULE_NAME = "exchanger"
const HELP = "Меняет сурвинги на TCA и наоборот"
const STRUCTURE = {
    rate: {
        _description: "Текущий курс валют"
    },
    info: {
        _description: "Инструкция по обмену валюты"    
    },
    buy: {
        currency: {
            _type: "string",
            _description: "Название валюты, которую Вы хотите купить: 'сурв' или 'tca'"
        },
        _description: "Купить валюту"
    },
    balance: {
        _description: "Узнать баланс бота"
    }
}

const config = new ConfigParser();
config.read(path.join(__dirname, "config.ini"))
const buy_TCA_price = Number(config.get("VARIABLES", "buy_TCA_price"))
const sell_TCA_price = Number(config.get("VARIABLES", "sell_TCA_price"))
if (!(Number.isFinite(buy_TCA_price) && Number.isFinite(sell_TCA_price)
      && buy_TCA_price > 0 && sell_TCA_price > 0 && buy_TCA_price <= sell_TCA_price)) {
    throw new Error("Обменник: некорректные buy_TCA_price / sell_TCA_price в config.ini")
}

class Module extends BaseModule {
    constructor () {
        super(MODULE_NAME, HELP, STRUCTURE)
        this.buyers = {}
        this.bal_tca = 0;
        this.bal_survings = 0;

        bus.on("update_bal_survings", (obj) => {
            this.bal_survings = obj.amount
        })

        bus.on("update_bal_tca", (obj) => {
            this.bal_tca = obj.amount
        })
    }

    _process(sender, args, parameters, unused_args) {
        let answ;
        if (args[0].name === "rate") {
            answ = `Купить у меня TCA: 1 TCA = ${sell_TCA_price}$. Продать мне TCA: 1 TCA = ${buy_TCA_price}$`
        } else if (args[0].name === "info") {
            answ = `Пропишите команду сmd ${this.module_name} buy {название валюты}. После этого переведите любую сумму - бот вернёт сдачу`
        } else if (args[0].name === "buy") {
            let currency = args[1].value.toLowerCase()
            if (currency.includes("сурв") || currency.includes("surv")) {
                if (this.bal_survings < sell_TCA_price) {
                    answ = `К сожалению, у бота на балансе меньше ${sell_TCA_price}$, поэтому купить сурвинги не получится :(`
                    return answ;
                }
                currency = "survings"
            } else if (currency.includes("tca") || currency.includes("тса")) {
                if (this.bal_tca < 1) {
                    answ = `К сожалению, у бота на балансе меньше одного TCA, поэтому купить их не получится :(`
                    return answ;
                }
                currency = "TCA"
            } else {
                answ = "Некорректна указана валюта. Доступны: 'сурвинги' и 'TCA'(без кавычек)"
                return answ;
            }
            this.buyers[sender.toLowerCase()] = currency
            answ = "Заявка успешно создана. Переведите любую сумму. Бот выдаст максимально доступное кол-во валюты и вернёт сдачу"
        } else if (args[0].name === "balance") {
            answ = `TCA: ${this.bal_tca}. Сурвинги: ${this.bal_survings}`
        }
        return answ;
    }

    payment_processing(nick, amount, currency, reason) {
        try {
            let answ;
            nick = nick.toLowerCase()
            const need_currency = currency === "survings" ? "TCA" : "survings"
            console.log("buyers:", this.buyers, [nick])
            if (this.buyers[nick]) {
                if (need_currency !== this.buyers[nick]) {
                    delete this.buyers[nick]
                    console.log([need_currency, this.buyers[nick]])
                    const answ = "Похоже, Вы ошиблись при вводе валюты. Заявка отменена. Чтобы обменять валюту, создайте новую заявку с корректной валютой"
                    this.actions.push({
                        type: "answ",
                        content: {
                            recipient: nick,
                            message: answ,
                            use_antiflood: true
                        }
                    })
                } else {
                    delete this.buyers[nick]
                    let survings_count = 0;
                    let tca_count = 0;
                    let success = false;
                    if (currency === "survings") {
                        tca_count = Math.min(this.bal_tca, Math.trunc(amount / sell_TCA_price))
                        survings_count = Math.round((amount - (tca_count * sell_TCA_price)) * 100) / 100
                        if (tca_count > 0) {
                            success = true;
                        }
                    } else if (currency === "TCA") {
                        survings_count = Math.min(
                            Math.trunc(this.bal_survings / buy_TCA_price) * buy_TCA_price,
                            amount * buy_TCA_price
                        )
                        tca_count = Math.trunc((amount * buy_TCA_price - survings_count) / buy_TCA_price)
                        if (survings_count > 0) {
                            success = true;
                        }
                    }
                    if (success) {
                        answ = "Поздравляю с успешной покупкой!"
                    } else {
                        answ = `Похоже, что-то пошло не так. Проверьте переведённую сумму и баланс бота с помощью команды: сmd ${this.module_name} balance`
                    }
                    if (survings_count > 0) {
                        this.actions.push({
                            type: "survings",
                            content: {
                                nick,
                                amount: survings_count,
                                reason: answ
                            }
                        })
                    } else {
                        this.actions.push({
                            type: "answ",
                            content: {
                                recipient: nick,
                                message: answ,
                                use_antiflood: true
                            }
                        })
                    }
                    if (tca_count > 0) {
                        this.actions.push({
                            type: "TCA",
                            content: {
                                nick,
                                amount: tca_count,
                            }
                        })
                    }
                    this.bal_tca -= tca_count
                    this.bal_survings -= survings_count 
                    return {used: true}
                }
            }
            return {used: false}
        } catch (error) {
            this.actions.push({
                type: "error", 
                content: {
                    module_name: this.module_name, 
                    error: error, 
                    args: [nick, amount, currency, reason],  
                    sender: nick
                }
            })
            return {"used": false}
        }
    }
}

module.exports = Module
