const ConfigParser = require('configparser');
const path = require("path");

const { BaseModule } = require(path.join(__dirname, "..", "base.js"))

const MODULE_NAME = "help"
const HELP = "Инфорация о командах"
const STRUCTURE = {
    номер_страницы: {
        _type: "int",
        _default: 1
    }
};

class HelpModule extends BaseModule {
    constructor () {
        super(MODULE_NAME, HELP, STRUCTURE)
    }

    _process(sender, args, parameters) {
        const answ = this.generate_help_message(Number(args[0].value))
        return answ
    }

    generate_help_message(num_page) {
        const modules = this.ModuleManager
        const CommandManager = this.CommandManager
        const help_list = Object.entries(modules.modules)
            .filter((elem) => CommandManager.modules_structure[elem[0]] && elem[1].cmd_processing)
            .map((elem) => [elem[0], elem[1].help])
        const info = this.ModuleManager.call_module("text").stats_split_into_pages(help_list, 3, num_page, "Информация о командах: ")
        if (info) {
            return info["answ"]
        } else {
            return "Ошибка"
        }
    }
}


module.exports = HelpModule

