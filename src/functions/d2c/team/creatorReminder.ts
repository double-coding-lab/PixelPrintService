/** 飞书仅提醒一名团队创建人，审批必须在已登录的站内信中操作。 */
export function deliverCreatorReminder(
  requestId: string,
  creatorUserId: string,
  origin: string,
  send: (body: {
    receive_id: string;
    msg_type: 'text';
    content: string;
    uuid: string;
  }) => Promise<unknown>,
) {
  const inbox = new URL('/workbench?teamInbox=1', origin);
  return send({
    receive_id: creatorUserId,
    msg_type: 'text',
    content: JSON.stringify({
      text: 'PixelPrint 有新的加入团队申请。前往站内信处理 ' + inbox.href,
    }),
    uuid: requestId,
  });
}
