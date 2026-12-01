import { createHash } from 'node:crypto';

export const APPROVED_INPUT_VERSION = 1;

export interface ApprovedCheckoutIdentity {
  root: string;
  gitMarker: string;
  gitDirectory: string;
}

export interface ApprovedInputV1 {
  version: typeof APPROVED_INPUT_VERSION;
  checkout: ApprovedCheckoutIdentity;
  documents: {
    prd: string;
    testSpec: string;
  };
}

const SHA256_HEX = /^[a-f0-9]{64}$/;
const FILE_IDENTITY = /^\d+:\d+:\d+$/;
const ROOT_KEYS = ['checkout', 'documents', 'version'];
const CHECKOUT_KEYS = ['gitDirectory', 'gitMarker', 'root'];
const DOCUMENT_KEYS = ['prd', 'testSpec'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  return actual.length === keys.length && actual.every((key, index) => key === keys[index]);
}

function isFileIdentity(value: unknown): value is string {
  return typeof value === 'string' && FILE_IDENTITY.test(value);
}

export function isApprovedInputV1(value: unknown): value is ApprovedInputV1 {
  if (!isRecord(value) || !hasOnlyKeys(value, ROOT_KEYS) ||
      value.version !== APPROVED_INPUT_VERSION || !isRecord(value.checkout) || !isRecord(value.documents) ||
      !hasOnlyKeys(value.checkout, CHECKOUT_KEYS) ||
      !hasOnlyKeys(value.documents, DOCUMENT_KEYS)) {
    return false;
  }
  return isFileIdentity(value.checkout.root) &&
    isFileIdentity(value.checkout.gitMarker) &&
    isFileIdentity(value.checkout.gitDirectory) &&
    typeof value.documents.prd === 'string' && SHA256_HEX.test(value.documents.prd) &&
    typeof value.documents.testSpec === 'string' && SHA256_HEX.test(value.documents.testSpec);
}

function approvedPath(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('/') && !/[\r\n]/.test(value);
}

function headerValues(prompt: string, name: 'PRD' | 'Test spec'): string[] {
  const prefix = `${name}: `;
  return prompt.split('\n')
    .filter((line) => line.startsWith(prefix))
    .map((line) => line.slice(prefix.length));
}

export function approvedInputDocumentRefsAreBound(
  prompt: string,
  metadata: Record<string, unknown> | undefined,
): boolean {
  const prdPath = metadata?.prdPath;
  const testSpecPath = metadata?.testSpecPath;
  if (!approvedPath(prdPath) || !approvedPath(testSpecPath) || prdPath === testSpecPath) {
    return false;
  }
  const prdHeaders = headerValues(prompt, 'PRD');
  const testSpecHeaders = headerValues(prompt, 'Test spec');
  return prdHeaders.length === 1 && testSpecHeaders.length === 1 &&
    prdHeaders[0] === prdPath && testSpecHeaders[0] === testSpecPath;
}

export function approvedInputDigest(input: ApprovedInputV1): string {
  const { checkout, documents } = input;
  return createHash('sha256').update(JSON.stringify([
    input.version, checkout.root, checkout.gitMarker, checkout.gitDirectory, documents.prd, documents.testSpec,
  ])).digest('hex');
}
