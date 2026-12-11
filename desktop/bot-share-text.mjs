// Adapted from Lovecast Inc., src/shared/bots/bot-text-scan.ts (desktop/licenses/lovecast.txt).
const SECRET_SHAPE = /\b(sk-[\w-]{8,}|sk-ant-[\w-]{8,}|xox[abprs]-[\w-]{8,}|xapp-[\w-]{8,}|gh[opsu]_[\w]{8,}|github_pat_\w{8,}|AKIA[0-9A-Z]{12,}|AIza[\w-]{20,}|tvly-[\w-]{8,}|eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{5,})/;
const KEY_BLOCK_START = /-----BEGIN [A-Z0-9 ]+-----/;
const KEY_BLOCK_END = /-----END [A-Z0-9 ]+-----/;
function wordsOf(line) {
    return line.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]/g, ' ');
}
function keyBlockLines(lines) {
    let inKeyBlock = false;
    return lines.map((raw)=>{
        const blockStarts = !inKeyBlock && KEY_BLOCK_START.test(raw);
        if (!inKeyBlock && !blockStarts) {
            return null;
        }
        inKeyBlock = !KEY_BLOCK_END.test(blockStarts ? raw.replace(KEY_BLOCK_START, '') : raw);
        return blockStarts ? 'block-start' : 'block';
    });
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
function hasSecretQueryParam(line) {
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
function commandWords(line) {
    return line.replace(/\|\|?|&&|;/g, ' $& ').split(/\s+/).map((word)=>word.replace(/^["'`(]+|["'`)]+$/g, '')).filter(Boolean);
}
const commandName = (word)=>(word.split('/').at(-1) ?? word).toLowerCase();
function pipesToShell(words, line) {
    if (FETCH_SUBSTITUTION.test(line)) {
        return true;
    }
    let fetched = false;
    for(let index = 0; index < words.length; index++){
        const name = commandName(words[index]);
        if (FETCH_TOOLS.has(name)) {
            fetched = true;
        } else if (fetched && words[index] === '|') {
            let next = index + 1;
            while(next < words.length && commandName(words[next]) === 'sudo'){
                next++;
            }
            if (next < words.length && SHELLS.has(commandName(words[next]))) {
                return true;
            }
        }
    }
    return false;
}
function runsSudo(words) {
    return words.some((word, index)=>commandName(word) === 'sudo' && index + 1 < words.length && (index === 0 || COMMAND_SEPARATORS.has(words[index - 1]) || words[index - 1] === '$'));
}
function sendsFile(words) {
    let curl = false;
    for(let index = 0; index < words.length; index++){
        const word = words[index];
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
export function hasUnsafeText(value) {
    return UNSAFE_TEXT.test(value);
}
export function withoutUnsafeText(value) {
    return value.replace(UNSAFE_TEXT_ALL, ' ');
}
const hasHiddenUnicode = (line)=>hasUnsafeText(line.replace(/[\t\r]/g, ''));
const WARNINGS = [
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
export function scanBotText(text) {
    const lines = (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text).split('\n');
    const flags = [];
    keyBlockLines(lines).forEach((block, index)=>{
        const raw = lines[index];
        const line = index + 1;
        if (block !== null || SECRET_SHAPE.test(raw) || hasSecretQueryParam(raw)) {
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
