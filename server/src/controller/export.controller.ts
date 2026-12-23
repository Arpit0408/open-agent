import type { RequestHandler } from 'express';
import { chatDAO } from '../DAO/chat.dao.js';
import type { ChatDAO } from '../DAO/chat.dao.js';
import { messageDAO } from '../DAO/message.dao.js';
import type { MessageDAO } from '../DAO/message.dao.js';
import { userDAO } from '../DAO/user.dao.js';
import type { UserDAO } from '../DAO/user.dao.js';
import { AppError } from '../utils/AppError.js';

const EXPORT_BATCH_SIZE = 50;

/** Streams a user's exportable profile, chats, and messages as a JSON download. */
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

    res.write(
      `{"exportedAt":${JSON.stringify(new Date().toISOString())},"user":${JSON.stringify(exportedUser)},"chats":[`,
    );

    let firstChat = true;
    let lastChatId: string | undefined;

    while (true) {
      const chatBatch = await this.chats.listBatchByUser(userId, EXPORT_BATCH_SIZE, lastChatId);
      if (chatBatch.length === 0) break;

      for (const chat of chatBatch) {
        if (!firstChat) res.write(',');
        firstChat = false;

        const chatId = chat._id.toString();
        res.write(
          `{"id":${JSON.stringify(chatId)},"title":${JSON.stringify(chat.title)},"disabledTools":${JSON.stringify(chat.disabledTools)},"createdAt":${JSON.stringify(chat.createdAt)},"updatedAt":${JSON.stringify(chat.updatedAt)},"messages":[`,
        );

        let firstMessage = true;
        let lastMessageId: string | undefined;

        while (true) {
          const messageBatch = await this.messages.listBatchByChatForUser(
            chatId,
            userId,
            EXPORT_BATCH_SIZE,
            lastMessageId,
          );
          if (messageBatch.length === 0) break;

          for (const msg of messageBatch) {
            if (!firstMessage) res.write(',');
            firstMessage = false;

            const exportedMessage = {
              id: msg._id.toString(),
              role: msg.role,
              content: msg.content,
              toolsUsed: msg.toolsUsed,
              ...(msg.usage ? { usage: msg.usage } : {}),
            };
            res.write(JSON.stringify(exportedMessage));
          }

          lastMessageId = messageBatch[messageBatch.length - 1]._id.toString();
          if (messageBatch.length < EXPORT_BATCH_SIZE) break;
        }

        res.write(']}');
      }

      lastChatId = chatBatch[chatBatch.length - 1]._id.toString();
      if (chatBatch.length < EXPORT_BATCH_SIZE) break;
    }

    res.write(']}');
    res.end();
  };
}

export const exportController = new ExportController();
