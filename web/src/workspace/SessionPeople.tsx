import React from 'react';
import { formatCreatorLabel } from './creatorLabel';
const accountKey = (key?: string | null) => key?.trim().toLowerCase() || '';
/** 照片不可用时，同一账号始终使用相同的头像配色。 */
export function Portrait({
  name,
  identity,
  title,
}: {
  name: string;
  identity?: string | null;
  title: string;
}) {
  const userId = accountKey(identity);
  const index = Array.from(userId || name).reduce((n, c) => (n * 31 + c.charCodeAt(0)) % 5, 0);
  return (
    <span className={'wb-portrait tone-' + index} title={title} role="img" aria-label={title}>
      {Array.from(name)[0] || '?'}
    </span>
  );
}

export default function SessionPeople({
  createdUserId,
  creatorName,
  collaboratorUserIds = [],
}: {
  createdUserId?: string | null;
  creatorName?: string | null;
  collaboratorUserIds?: string[];
}) {
  const others = [...new Set(collaboratorUserIds.map(accountKey))].filter(
    (key) => key && key !== accountKey(createdUserId),
  );

  const author = formatCreatorLabel(createdUserId, creatorName);
  const names = others.map((key) => formatCreatorLabel(key));
  const short = (name: string) => name.split('（')[0];
  return (
    <span className="wb-people">
      <Portrait name={short(author)} identity={createdUserId} title={'作者 ' + author} />
      <span className="wb-author" title={author}>
        {short(author)}
      </span>
      {others.length > 0 && (
        <span className="wb-stack" title={'协作者 ' + names.join('、')}>
          {others.slice(0, 3).map((key, i) => (
            <Portrait
              key={key}
              identity={key}
              title={'协作者 ' + names[i]}
              name={short(names[i])}
            />
          ))}
          {others.length > 3 && <span className="wb-portrait">+{others.length - 3}</span>}
        </span>
      )}
    </span>
  );
}
