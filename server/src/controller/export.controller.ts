import type { RequestHandler, Response } from 'express';
import { chatDAO } from '../DAO/chat.dao.js';
import type { ChatDAO } from '../DAO/chat.dao.js';
import { messageDAO } from '../DAO/message.dao.js';
import type { MessageDAO } from '../DAO/message.dao.js';
import { userDAO } from '../DAO/user.dao.js';
import type { UserDAO } from '../DAO/user.dao.js';
import { AppError } from '../utils/AppError.js';

const EXPORT_BATCH_SIZE = 50;

/** Streams a user's exportable profile, chats, and messages as a JSON download. */

async function writeChunk(res: Response, chunk: string, isDisconnected: () => boolean): Promise<boolean> {
  if (isDisconnected()) return false;
  if (res.write(chunk)) return true;
  if (isDisconnected()) return false;

  await new Promise<void>((resolve) => {
    const onDone = () => {
      res.off('drain', onDone);
      res.off('close', onDone);
      resolve();
    };
    res.once('drain', onDone);
    res.once('close', onDone);
  });

  return !isDisconnected();
}

export class ExportController {
  constructor(
    private readonly users: UserDAO = userDAO,
    private readonly chats: ChatDAO = chatDAO,
    private readonly messages: MessageDAO = messageDAO,
  ) {}

  exportMyData: RequestHandler = async (req, res) => {
    const userId = req.userId;
    if (!userId) throw new AppError(401, 'UNAUTHORIZED', 'Authentication is required');

    const user = await this.users.findById(userId);
    if (!user) throw new AppError(404, 'USER_NOT_FOUND', 'Account not found');

    const exportedUser = {
      id: user._id.toString(),
      name: user.name,
      email: user.email,
    };

    const date = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="quietchat-export-${date}.json"`);
    res.setHeader('Cache-Control', 'no-store');

    let closed = false;
    const onClose = () => {
      if (!res.writableEnded) closed = true;
    };
    res.once('close', onClose);
    const isDisconnected = () => closed || res.destroyed;

    if (
      !(await writeChunk(
        res,
        `{"exportedAt":${JSON.stringify(new Date().toISOString())},"user":${JSON.stringify(exportedUser)},"chats":[`,
        isDisconnected,
      ))
    ) {
      return;
    }

    let firstChat = true;
    let lastChatId: string | undefined;

    while (!isDisconnected()) {
      const chatBatch = await this.chats.listBatchByUser(userId, EXPORT_BATCH_SIZE, lastChatId);
      if (chatBatch.length === 0) break;

      for (const chat of chatBatch) {
        if (!firstChat && !(await writeChunk(res, ',', isDisconnected))) return;
        firstChat = false;

        const chatId = chat._id.toString();
        if (
          !(await writeChunk(
            res,
            `{"id":${JSON.stringify(chatId)},"title":${JSON.stringify(chat.title)},"disabledTools":${JSON.stringify(chat.disabledTools)},"createdAt":${JSON.stringify(chat.createdAt)},"updatedAt":${JSON.stringify(chat.updatedAt)},"messages":[`,
            isDisconnected,
          ))
        ) {
          return;
        }

        let firstMessage = true;
        let lastMessageCursor: { createdAt: Date; id: string } | undefined;
        while (!isDisconnected()) {
          const messageBatch = await this.messages.listBatchByChatForUser(
            chatId,
            userId,
            EXPORT_BATCH_SIZE,
            lastMessageCursor,
          );
          if (messageBatch.length === 0) break;

          for (const msg of messageBatch) {
            if (!firstMessage && !(await writeChunk(res, ',', isDisconnected))) return;
            firstMessage = false;

            const exportedMessage = {
              id: msg._id.toString(),
              role: msg.role,
              content: msg.content,
              toolsUsed: msg.toolsUsed,
              ...(msg.usage ? { usage: msg.usage } : {}),
            };
            if (!(await writeChunk(res, JSON.stringify(exportedMessage), isDisconnected))) return;
          }

          const lastMessage = messageBatch[messageBatch.length - 1];
          lastMessageCursor = {
            createdAt: lastMessage.createdAt,
            id: lastMessage._id.toString(),
          };
          if (messageBatch.length < EXPORT_BATCH_SIZE) break;
        }

        if (!(await writeChunk(res, ']}', isDisconnected))) return;
      }

      lastChatId = chatBatch[chatBatch.length - 1]._id.toString();
      if (chatBatch.length < EXPORT_BATCH_SIZE) break;
    }

    if (!(await writeChunk(res, ']}', isDisconnected))) return;
    res.off('close', onClose);
    res.end();
  };
}

export const exportController = new ExportController();
