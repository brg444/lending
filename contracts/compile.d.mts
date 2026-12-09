export type Diagnostic = {
  severity: string;
  code?: string;
  file?: string;
  start?: { line: number; column: number };
  message: string;
};

export function forTwoKeyOperator(artifact: unknown): unknown;
export function loadContractSources(dir: string): Record<string, string>;
export function compileContract(
  entry: string,
  dir: string,
): Promise<{ artifact: unknown | null; diagnostics: Diagnostic[] }>;
