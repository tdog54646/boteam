/* Webhook matching adapted from Lovecast Inc. (022b68a).
MIT License

Copyright (c) 2026 Lovecast Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/
export const WEBHOOK_FILTER_LIMITS = {
    maxWhere: 8,
    maxValues: 10,
    maxPick: 12,
    maxPathLength: 200,
    maxValueLength: 200,
    maxSubjectLength: 256,
    maxRuleBytes: 2560
};
export const WEBHOOK_BODY_LIMITS = {
    maxDepth: 128,
    maxNodes: 100_000
};
export const WEBHOOK_WHERE_OPS = [
    '=',
    '!=',
    'in',
    'contains',
    'exists',
    '!exists'
];
const SEGMENT = /^([^.[\]\s]+)((?:\[\d{1,6}\])*)$/;
const FORBIDDEN_SEGMENTS = new Set([
    '__proto__',
    'prototype',
    'constructor'
]);
const ROOTS = new Set([
    'body',
    'headers'
]);
function pathSteps(path) {
    if (path.length === 0 || path.length > WEBHOOK_FILTER_LIMITS.maxPathLength) {
        return null;
    }
    const steps = [];
    for (const part of path.split('.')){
        const match = SEGMENT.exec(part);
        const key = match?.[1];
        if (key === undefined || FORBIDDEN_SEGMENTS.has(key)) {
            return null;
        }
        steps.push(steps.length === 1 && steps[0] === 'headers' ? key.toLowerCase() : key);
        for (const [, index] of match?.[2]?.matchAll(/\[(\d+)\]/g) ?? []){
            steps.push(Number(index));
        }
    }
    return typeof steps[0] === 'string' && ROOTS.has(steps[0]) ? steps : null;
}
function valueAt(call, path) {
    const steps = pathSteps(path);
    let value = steps ? call : undefined;
    for (const step of steps ?? []){
        if (typeof step === 'number') {
            value = Array.isArray(value) ? value[step] : undefined;
        } else {
            value = typeof value === 'object' && value !== null && !Array.isArray(value) ? Object.getOwnPropertyDescriptor(value, step)?.value : undefined;
        }
    }
    return value;
}
const isExactNumber = (value)=>Math.abs(value) <= Number.MAX_SAFE_INTEGER;
function scalarText(value) {
    if (typeof value === 'number') {
        return isExactNumber(value) ? String(value) : null;
    }
    return typeof value === 'string' || typeof value === 'boolean' ? String(value) : null;
}
const NUMBER = /^-?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
function equalsValue(item, expected) {
    if (typeof item !== 'number') {
        return scalarText(item) === expected;
    }
    const value = NUMBER.test(expected) ? Number(expected) : Number.NaN;
    return isExactNumber(item) && isExactNumber(value) && item === value;
}
const containsText = (text, needle)=>text !== null && text.toLowerCase().includes(needle.toLowerCase());
function whereMatches({ path, op, values = [] }, call) {
    const value = valueAt(call, path);
    const present = value !== undefined && value !== null;
    const items = Array.isArray(value) ? value : [
        value
    ];
    const equal = ()=>present && values.some((expected)=>items.some((item)=>equalsValue(item, expected)));
    switch(op){
        case 'exists':
            return present;
        case '!exists':
            return !present;
        case '=':
        case 'in':
            return equal();
        case '!=':
            return !equal();
        case 'contains':
            return present && values.some((needle)=>items.some((item)=>containsText(scalarText(item), needle)));
    }
}
export function webhookCallSubject(filters, call) {
    const text = filters.subjectFrom === undefined ? null : scalarText(valueAt(call, filters.subjectFrom));
    return text && text.length <= WEBHOOK_FILTER_LIMITS.maxSubjectLength ? text : undefined;
}
export function webhookBodyFits(body) {
    const { maxDepth, maxNodes } = WEBHOOK_BODY_LIMITS;
    const containers = [];
    const push = (value, depth)=>{
        if (typeof value === 'object' && value !== null) {
            containers.push({
                value,
                depth
            });
        }
    };
    push(body, 1);
    let nodes = 1;
    for(let next = containers.pop(); next; next = containers.pop()){
        const children = Object.values(next.value);
        nodes += children.length;
        if (next.depth > maxDepth || nodes > maxNodes) {
            return false;
        }
        for (const child of children){
            push(child, next.depth + 1);
        }
    }
    return true;
}
function bodyText(body) {
    if (typeof body === 'string') {
        return body;
    }
    return webhookBodyFits(body) ? JSON.stringify(body) ?? '' : null;
}
export function matchesWebhookCall(filters, call) {
    return (filters.where ?? []).every((clause)=>whereMatches(clause, call)) && (!filters.textContains || containsText(bodyText(call.body), filters.textContains)) && (!filters.subject || filters.subject.toLowerCase() === webhookCallSubject(filters, call)?.toLowerCase());
}
export function webhookPicks(filters, call) {
    return (filters.pick ?? []).flatMap((path)=>{
        const value = valueAt(call, path);
        return value === undefined ? [] : [
            {
                path,
                value
            }
        ];
    });
}
function arityProblem({ path, op, values = [] }) {
    const [least, most, words] = op === 'in' ? [
        1,
        WEBHOOK_FILTER_LIMITS.maxValues,
        `1 to ${WEBHOOK_FILTER_LIMITS.maxValues} values`
    ] : op === 'exists' || op === '!exists' ? [
        0,
        0,
        'no value'
    ] : [
        1,
        1,
        'one value'
    ];
    return values.length < least || values.length > most ? `where="${path} ${op}" takes ${words}.` : null;
}
export function webhookFiltersProblem(filters) {
    const { maxWhere, maxPick, maxValueLength } = WEBHOOK_FILTER_LIMITS;
    const where = filters.where ?? [];
    const pick = filters.pick ?? [];
    if (where.length > maxWhere || pick.length > maxPick) {
        return `A webhook takes at most ${maxWhere} where= clauses and ${maxPick} pick= paths.`;
    }
    const paths = [
        ...where.map(({ path })=>path),
        ...pick,
        ...filters.subjectFrom === undefined ? [] : [
            filters.subjectFrom
        ]
    ];
    const badPath = paths.find((path)=>!pathSteps(path));
    if (badPath !== undefined) {
        return `"${badPath}" isn't a path. Start at body or headers, join keys with dots and write array items as [0]; __proto__, prototype and constructor can't be named.`;
    }
    const arity = where.map(arityProblem).find((problem)=>problem !== null);
    if (arity) {
        return arity;
    }
    const texts = [
        ...where.flatMap(({ values = [] })=>values),
        ...[
            filters.textContains,
            filters.subject
        ].filter((text)=>text !== undefined)
    ];
    if (texts.some((text)=>text.length === 0 || text.length > maxValueLength)) {
        return `Each value, contains= and subject= takes 1 to ${maxValueLength} characters.`;
    }
    if (filters.subject !== undefined && filters.subjectFrom === undefined) {
        return "subject= needs subject-from=, which says where each call's subject is.";
    }
    return null;
}
export function webhookRuleBytes(rule) {
    return new TextEncoder().encode(JSON.stringify(rule)).length;
}
