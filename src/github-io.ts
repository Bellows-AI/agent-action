import { randomUUID } from 'node:crypto';

export type Level = 'error' | 'warning' | 'notice';

export const escapeData = (value: string): string =>
    value.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');

export const annotation = (level: Level, message: string): string => `::${level}::${escapeData(message)}`;
export const maskLine = (value: string): string => `::add-mask::${escapeData(value)}`;

/** One output as a delimited block, so a multi-line value survives. */
export const outputBlock = (name: string, value: string, delimiter = `ghadelimiter_${randomUUID()}`): string =>
    `${name}<<${delimiter}\n${value}\n${delimiter}\n`;
