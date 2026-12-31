import type { Metafile } from 'esbuild';

export function buildCli(outfile?: string, define?: Record<string, string>): Promise<Metafile[]>;
export function buildProgram(entry: string, outfile: string, define?: Record<string, string>): Promise<Metafile[]>;
export function buildMember(outfile?: string): Promise<Metafile[]>;
export function buildAssistant(outfile?: string): Promise<Metafile[]>;
export function buildViewHtml(): Promise<string>;
export function buildStatusApp(outfile?: string): Promise<Metafile[]>;
