// Adapted from Lovecast Inc., src/shared/bots/bot-text-scan.ts (desktop/licenses/lovecast.txt).
const SECRET_SHAPE = /\b(sk-[\w-]{8,}|sk-ant-[\w-]{8,}|xox[abprs]-[\w-]{8,}|xapp-[\w-]{8,}|gh[opsu]_[\w]{8,}|github_pat_\w{8,}|AKIA[0-9A-Z]{12,}|AIza[\w-]{20,}|tvly-[\w-]{8,}|eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{5,})/;
const KEY_BLOCK_START = /-----BEGIN [A-Z0-9 ]+-----/;
const KEY_BLOCK_END = /-----END [A-Z0-9 ]+-----/;
function wordsOf(line: string) {
    return line.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]/g, ' ');
}
const SECRET_PARAM_WORDS = new Set([
    'key',
    'apikey',
    'token',
    'secret',
    'password',
    'passwd',
    'pwd',
    'sig',
    'signature',
    'auth',
    'credential',
    'credentials'
]);
function hasSecretQueryParam(line: string) {
    for (const word of line.split(/\s+/)){
        const scheme = word.indexOf('://');
        const query = scheme > 0 ? word.indexOf('?', scheme) : -1;
        if (query === -1) {
            continue;
        }
        for (const [name, value] of new URLSearchParams(word.slice(query + 1).split('#')[0])){
            const words = wordsOf(name).toLowerCase().split(/[\s.]+/);
            if (value && words.some((part)=>SECRET_PARAM_WORDS.has(part))) {
                return true;
            }
        }
    }
    return false;
}
const FETCH_TOOLS = new Set([
    'curl',
    'wget'
]);
const SHELLS = new Set([
    'sh',
    'bash',
    'zsh',
    'dash',
    'ksh',
    'fish',
    'pwsh',
    'powershell',
    'python',
    'python3',
    'node',
    'perl',
    'ruby'
]);
const COMMAND_SEPARATORS = new Set([
    '|',
    '||',
    '&&',
    ';'
]);
const FETCH_SUBSTITUTION = /(?:<\(|\$\()\s*(?:curl|wget)\b/i;
const DATA_OPTION = /^(?:-d|--data(?:-binary|-raw|-urlencode|-ascii)?|--json)$/;
const FORM_OPTION = /^(?:-F|--form)$/;
const UPLOAD_OPTION = /^(?:-T|--upload-file)$/;
function commandWords(line: string) {
    return line.replace(/\|\|?|&&|;/g, ' $& ').split(/\s+/).map((word)=>word.replace(/^["'`(]+|["'`)]+$/g, '')).filter(Boolean);
}
const commandName = (word: string)=>(word.split('/').at(-1) ?? word).toLowerCase();
function pipesToShell(words: string[], line: string) {
    if (FETCH_SUBSTITUTION.test(line)) {
        return true;
    }
    let fetched = false;
    for (const [index, word] of words.entries()){
        const name = commandName(word);
        if (FETCH_TOOLS.has(name)) {
            fetched = true;
        } else if (fetched && word === '|') {
            let next = index + 1;
            let target = words[next];
            while(target && commandName(target) === 'sudo'){
                target = words[++next];
            }
            if (target && SHELLS.has(commandName(target))) {
                return true;
            }
        }
    }
    return false;
}
function runsSudo(words: string[]) {
    return words.some((word, index)=>{
        const previous = words[index - 1];
        return commandName(word) === 'sudo' && index + 1 < words.length && (previous === undefined || COMMAND_SEPARATORS.has(previous) || previous === '$');
    });
}
function sendsFile(words: string[]) {
    let curl = false;
    for (const [index, word] of words.entries()){
        if (commandName(word) === 'curl') {
            curl = true;
            continue;
        }
        if (!curl) {
            continue;
        }
        if (COMMAND_SEPARATORS.has(word)) {
            curl = false;
            continue;
        }
        const equals = word.startsWith('--') ? word.indexOf('=') : -1;
        const option = equals === -1 ? word : word.slice(0, equals);
        const value = equals === -1 ? words[index + 1] ?? '' : word.slice(equals + 1);
        if (UPLOAD_OPTION.test(option) || DATA_OPTION.test(option) && value.startsWith('@') || FORM_OPTION.test(option) && /^[^=]*=[@<]/.test(value) || /^-d@|^-F[^=]*=[@<]/.test(word)) {
            return true;
        }
    }
    return false;
}
const UNSAFE_TEXT_SOURCE = '[\\u0000-\\u001f\\u007f-\\u009f\\u061c\\u200b-\\u200f\\u202a-\\u202e\\u2066-\\u2069\\ufeff]';
const UNSAFE_TEXT = new RegExp(UNSAFE_TEXT_SOURCE, 'u');
const UNSAFE_TEXT_ALL = new RegExp(UNSAFE_TEXT_SOURCE, 'gu');
export function hasUnsafeText(value: string) {
    return UNSAFE_TEXT.test(value);
}
export function withoutUnsafeText(value: string) {
    return value.replace(UNSAFE_TEXT_ALL, ' ');
}
const hasHiddenUnicode = (line: string)=>hasUnsafeText(line.replace(/[\t\r]/g, ''));
type Warning = 'pipe-to-shell' | 'sudo' | 'sends-file' | 'hidden-unicode';
export interface BotTextFlag { kind: Warning | 'secret', line: number }
const WARNINGS: [Warning, (words: string[], line: string) => boolean][] = [
    [
        'pipe-to-shell',
        pipesToShell
    ],
    [
        'sudo',
        runsSudo
    ],
    [
        'sends-file',
        sendsFile
    ],
    [
        'hidden-unicode',
        (_words, line)=>hasHiddenUnicode(line)
    ]
];
export function scanBotText(text: string) {
    const lines = (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text).split('\n');
    const flags: BotTextFlag[] = [];
    let inKeyBlock = false;
    lines.forEach((raw, index)=>{
        const line = index + 1;
        const blockStarts = !inKeyBlock && KEY_BLOCK_START.test(raw);
        const block = inKeyBlock || blockStarts;
        inKeyBlock = block && !KEY_BLOCK_END.test(blockStarts ? raw.replace(KEY_BLOCK_START, '') : raw);
        if (block || SECRET_SHAPE.test(raw) || hasSecretQueryParam(raw)) {
            flags.push({
                kind: 'secret',
                line
            });
        }
        const words = commandWords(raw);
        for (const [kind, detect] of WARNINGS){
            if (detect(words, raw)) {
                flags.push({
                    kind,
                    line
                });
            }
        }
    });
    return flags;
}
