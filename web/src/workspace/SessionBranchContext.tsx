import { createContext } from 'react';
import type { ForkSessionProps } from './ForkSession';

/** 会话层提供分支所需来源和导航，版本面板不读取全局路由或最新产物。 */
export const SessionBranchContext = createContext<Omit<ForkSessionProps, 'source'> | null>(null);
