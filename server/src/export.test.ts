import { EventEmitter } from 'node:events';
import type { NextFunction, Request, Response } from 'express';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ExportController } from './controller/export.controller.js';
import type { ChatDAO } from './DAO/chat.dao.js';
import type { MessageDAO } from './DAO/message.dao.js';
import type { UserDAO } from './DAO/user.dao.js';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import request from 'supertest';
import { createApp } from './app.js';
import { ChatModel } from './models/chat.model.js';
import { MessageModel } from './models/message.model.js';
import { UserModel } from './models/user.model.js';

const app = createApp();
let mongo: MongoMemoryServer;

async function registerUser(name: string, email: string) {
  const response = await request(app).post('/api/auth/register').send({
    name,
    email,
    password: 'valid-pass-123',
  });
  return {
    id: response.body.data.user.id as string,
    token: response.body.data.accessToken as string,
  };
}

describe('GET /api/auth/me/export', () => {
  beforeAll(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri());
  });

  afterEach(async () => {
    await Promise.all([UserModel.deleteMany({}), ChatModel.deleteMany({}), MessageModel.deleteMany({})]);
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongo.stop();
  });

  it('requires authentication', async () => {
    const response = await request(app).get('/api/auth/me/export');
    expect(response.status).toBe(401);
  });

  it('exports only the current user data without secrets and orders messages oldest first', async () => {
    const alice = await registerUser('Alice', 'alice@example.com');
    const bob = await registerUser('Bob', 'bob@example.com');

    await UserModel.updateOne({ _id: alice.id }, { $set: { googleId: 'google-secret-id-123' } });

    const aliceChat = await ChatModel.create({ userId: alice.id, title: 'Alice chat' });
    const bobChat = await ChatModel.create({ userId: bob.id, title: 'Bob secret chat' });

    await MessageModel.create({
      chatId: aliceChat._id,
      userId: alice.id,
      role: 'user',
      content: 'First question',
      createdAt: new Date('2026-01-01T10:00:00.000Z'),
    });
    await MessageModel.create({
      chatId: aliceChat._id,
      userId: alice.id,
      role: 'assistant',
      content: 'Second answer',
      createdAt: new Date('2026-01-01T10:01:00.000Z'),
    });
    await MessageModel.create({
      chatId: bobChat._id,
      userId: bob.id,
      role: 'user',
      content: 'Bob private message',
    });

    const response = await request(app)
      .get('/api/auth/me/export')
      .set('Authorization', `Bearer ${alice.token}`);

    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['content-disposition']).toMatch(
      /^attachment; filename="quietchat-export-\d{4}-\d{2}-\d{2}\.json"$/,
    );

    const payload = JSON.parse(response.text) as {
      exportedAt: string;
      user: Record<string, unknown>;
      chats: Array<{
        id: string;
        title: string;
        messages: Array<{ content: string; role: string }>;
      }>;
    };

    expect(payload.user.email).toBe('alice@example.com');
    expect(payload.user.name).toBe('Alice');
    expect(payload.user).not.toHaveProperty('passwordHash');
    expect(payload.user).not.toHaveProperty('refreshTokenHash');
    expect(payload.user).not.toHaveProperty('googleId');
    expect(response.text).not.toContain('google-secret-id-123');
    expect(response.text).not.toContain('Bob secret chat');
    expect(response.text).not.toContain('Bob private message');

    expect(payload.chats).toHaveLength(1);
    expect(payload.chats[0].title).toBe('Alice chat');
    expect(payload.chats[0].messages.map((m) => m.content)).toEqual(['First question', 'Second answer']);
  });

  it('paginates large chat histories across multiple batches', async () => {
    const alice = await registerUser('Alice', 'alice-batch@example.com');
    const chat = await ChatModel.create({ userId: alice.id, title: 'Long chat' });

    const docs = Array.from({ length: 55 }, (_, i) => ({
      chatId: chat._id,
      userId: alice.id,
      role: i % 2 === 0 ? ('user' as const) : ('assistant' as const),
      content: `msg-${i}`,
      createdAt: new Date(1_700_000_000_000 + i * 1000),
    }));
    await MessageModel.insertMany(docs);

    const response = await request(app)
      .get('/api/auth/me/export')
      .set('Authorization', `Bearer ${alice.token}`);

    expect(response.status).toBe(200);
    const payload = JSON.parse(response.text) as {
      chats: Array<{ messages: Array<{ content: string }> }>;
    };
    expect(payload.chats[0].messages).toHaveLength(55);
    expect(payload.chats[0].messages[0].content).toBe('msg-0');
    expect(payload.chats[0].messages[54].content).toBe('msg-54');
  });
  it('paginates across multiple chat batches and preserves same-timestamp order', async () => {
    const alice = await registerUser('Alice', 'alice-chats@example.com');
    const chats = Array.from({ length: 55 }, (_, i) => ({
      userId: alice.id,
      title: `Chat ${i}`,
    }));
    const inserted = await ChatModel.insertMany(chats);

    const sameTime = new Date('2026-02-01T12:00:00.000Z');
    await MessageModel.create({
      chatId: inserted[0]._id,
      userId: alice.id,
      role: 'user',
      content: 'Same-time A',
      createdAt: sameTime,
    });
    await MessageModel.create({
      chatId: inserted[0]._id,
      userId: alice.id,
      role: 'assistant',
      content: 'Same-time B',
      createdAt: sameTime,
    });

    const response = await request(app)
      .get('/api/auth/me/export')
      .set('Authorization', `Bearer ${alice.token}`);

    expect(response.status).toBe(200);
    const payload = JSON.parse(response.text) as {
      chats: Array<{ title: string; messages: Array<{ content: string }> }>;
    };
    expect(payload.chats).toHaveLength(55);
    expect(payload.chats[0].messages.map((m) => m.content)).toEqual(['Same-time A', 'Same-time B']);
  });
});

describe('ExportController backpressure and disconnect', () => {
  function createMockRes(writeImpl: (chunk: string) => boolean) {
    const emitter = new EventEmitter();
    const res = Object.assign(emitter, {
      writableEnded: false,
      destroyed: false,
      setHeader: vi.fn(),
      write: vi.fn((chunk: string) => writeImpl(chunk)),
      end: vi.fn(() => {
        res.writableEnded = true;
      }),
    });
    return res;
  }

  it('waits for drain before reading the next batch on a slow client', async () => {
    const user = { _id: { toString: () => 'u1' }, name: 'Alice', email: 'a@example.com' };
    const chatBatch = Array.from({ length: 50 }, (_, i) => ({
      _id: { toString: () => `c${i}` },
      title: `Chat ${i}`,
      disabledTools: [],
      createdAt: new Date(),
      updatedAt: new Date(),
    }));

    const listBatchByUser = vi.fn().mockResolvedValueOnce(chatBatch).mockResolvedValueOnce([]);
    const listBatchByChatForUser = vi.fn().mockResolvedValue([]);

    const controller = new ExportController(
      { findById: vi.fn().mockResolvedValue(user) } as unknown as UserDAO,
      { listBatchByUser } as unknown as ChatDAO,
      { listBatchByChatForUser } as unknown as MessageDAO,
    );

    let writeCalls = 0;
    const res = createMockRes(() => {
      writeCalls += 1;
      return writeCalls !== 2;
    });

    const req = { userId: 'u1' } as unknown as Request;
    const next = vi.fn() as unknown as NextFunction;
    const done = controller.exportMyData(req, res as unknown as Response, next);

    await vi.waitFor(() => expect(writeCalls).toBe(2));
    expect(listBatchByUser).toHaveBeenCalledTimes(1);

    res.emit('drain');
    await done;

    expect(listBatchByUser).toHaveBeenCalledTimes(2);
    expect(res.end).toHaveBeenCalledOnce();
  });

  it('stops reading from the database when the client disconnects', async () => {
    const user = { _id: { toString: () => 'u1' }, name: 'Alice', email: 'a@example.com' };
    const chatBatch = Array.from({ length: 50 }, (_, i) => ({
      _id: { toString: () => `c${i}` },
      title: `Chat ${i}`,
      disabledTools: [],
      createdAt: new Date(),
      updatedAt: new Date(),
    }));

    const listBatchByUser = vi.fn().mockResolvedValueOnce(chatBatch).mockResolvedValueOnce([]);
    const listBatchByChatForUser = vi.fn().mockResolvedValue([]);

    const controller = new ExportController(
      { findById: vi.fn().mockResolvedValue(user) } as unknown as UserDAO,
      { listBatchByUser } as unknown as ChatDAO,
      { listBatchByChatForUser } as unknown as MessageDAO,
    );

    let writeCalls = 0;
    const res = createMockRes(() => {
      writeCalls += 1;
      return writeCalls !== 2;
    });

    const req = { userId: 'u1' } as unknown as Request;
    const next = vi.fn() as unknown as NextFunction;
    const done = controller.exportMyData(req, res as unknown as Response, next);

    await vi.waitFor(() => expect(writeCalls).toBe(2));
    res.emit('close');
    await done;

    expect(listBatchByUser).toHaveBeenCalledTimes(1);
    expect(res.end).not.toHaveBeenCalled();
  });
});