import { startFigma } from './hosts/figma.mjs';
import { safeHttpsLink } from './core/settings.mjs';
// Authorization links originate from our own platform and are separately limited to HTTPS.
startFigma(figma, __html__, safeHttpsLink);
