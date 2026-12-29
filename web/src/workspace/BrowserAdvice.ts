import { createContext } from 'react';
import { browserChecks, type BrowserCheck } from '../../../src/shared/browserObservation';

/** 建议只影响面板的提示。当前预览必须仍持有用户选中的原节点。 */
export const BrowserAdvice = createContext<string | undefined>(undefined);

export function suggestedCheck(
  detail: string | undefined,
  reference: string | undefined,
): BrowserCheck | undefined {
  if (!reference || !detail) return;
  return (Object.keys(browserChecks) as BrowserCheck[]).find(
    (key) => detail === `建议验证「${browserChecks[key]}」 · ${reference}`,
  );
}
