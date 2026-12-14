import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const INPUTS = [
    'board-url',
    'agent',
    'token',
    'input',
    'repo',
    'base-branch',
    'reply',
    'wait',
    'timeout',
    'dedupe-key',
    'fail-on',
    'matrix',
];
const OUTPUTS = ['invocation-id', 'task-id', 'task-url', 'status', 'summary'];

const read = (path: string): string => readFileSync(path, 'utf8');

/** The keys indented four spaces under a top-level section of action.yml. */
function section(lines: string[], name: string): string[] {
    const start = lines.indexOf(`${name}:`);
    if (start < 0) return [];
    const keys: string[] = [];
    for (const line of lines.slice(start + 1)) {
        if (/^\S/.test(line)) break;
        const match = /^ {4}([a-z-]+):/.exec(line);
        if (match?.[1]) keys.push(match[1]);
    }
    return keys;
}

function sourceFiles(dir: string): string[] {
    let entries: string[];
    try {
        entries = readdirSync(dir, { recursive: true, encoding: 'utf8' });
    } catch {
        return [];
    }
    return entries.filter((entry) => entry.endsWith('.ts')).map((entry) => join(dir, entry));
}

describe('repository shape', () => {
    it('action.yml declares the documented inputs and outputs', () => {
        const lines = read('action.yml').split('\n');
        expect(section(lines, 'inputs')).toEqual(INPUTS);
        expect(section(lines, 'outputs')).toEqual(OUTPUTS);
        expect(lines.find((line) => line.trim().startsWith('using:'))?.trim()).toBe('using: node24');
        expect(lines.find((line) => line.trim().startsWith('main:'))?.trim()).toBe('main: dist/index.js');
    });

    it('package.json declares no runtime dependencies and src imports only node: modules and relative files', () => {
        const pkg = JSON.parse(read('package.json')) as Record<string, unknown>;
        expect(pkg).not.toHaveProperty('dependencies');
        const specifiers = sourceFiles('src').flatMap((file) =>
            [...read(file).matchAll(/from '([^']+)'/g)].map((match) => match[1] ?? '')
        );
        for (const specifier of specifiers) {
            expect(specifier.startsWith('node:') || specifier.startsWith('./'), specifier).toBe(true);
        }
    });

    it('the license is the MIT license of the main repository', () => {
        const license = read('LICENSE');
        expect(license.startsWith('MIT License')).toBe(true);
        expect(license).toContain('Permission is hereby granted, free of charge');
    });

    it('ci runs typecheck, lint, test and the dist drift check', () => {
        const ci = read('.github/workflows/ci.yml');
        expect(ci).toContain('npm run typecheck');
        expect(ci).toContain('npm run lint');
        expect(ci).toContain('npm test');
        expect(ci).toContain('npm run build && git diff --exit-code dist');
    });

    it('README documents every input and never pairs pull_request_target with a head checkout', () => {
        const readme = read('README.md');
        for (const name of INPUTS) expect(readme, name).toContain(`\`${name}\``);
        for (const name of OUTPUTS) expect(readme, name).toContain(`\`${name}\``);
        expect(readme).toContain('permissions');
        const fenced = readme.split(/^```.*$/m).filter((_, index) => index % 2 === 1);
        for (const chunk of fenced) {
            expect(chunk.includes('pull_request_target') && chunk.includes('github.event.pull_request.head')).toBe(
                false
            );
        }
    });
});
