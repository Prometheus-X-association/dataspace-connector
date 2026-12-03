import { expect } from 'chai';
import { startServer, AppServer } from '../../server';
import request from 'supertest';
import { config, setupEnvironment } from '../../config/environment';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import dotenv from 'dotenv';
import { getSecretKey, getServiceKey } from '../../libs/loaders/configuration';
dotenv.config({ path: '.env.test' });

describe('Login hardening', () => {
    let serverInstance: AppServer;
    let mongoServer: MongoMemoryServer;
    process.env.NODE_ENV = 'test';

    before(async () => {
        mongoServer = await MongoMemoryServer.create();
        await mongoose.connect(mongoServer.getUri());
        setupEnvironment('test');
        serverInstance = await startServer(config.port);
    });

    after(async () => {
        serverInstance.server.close();
        await mongoose.connection.close();
        await mongoServer.stop();
    });

    it('rejects credentials that are not strings', async () => {
        const response = await request(serverInstance.app)
            .post('/login')
            .send({ serviceKey: { $ne: null }, secretKey: { $ne: null } });
        expect(response.status).to.equal(400);
    });

    it('rejects a wrong secret for a known service key', async () => {
        const response = await request(serverInstance.app)
            .post('/login')
            .send({ serviceKey: await getServiceKey(), secretKey: 'wrong' });
        expect(response.status).to.equal(404);
    });

    it('accepts valid credentials', async () => {
        const response = await request(serverInstance.app)
            .post('/login')
            .send({
                serviceKey: await getServiceKey(),
                secretKey: await getSecretKey(),
            });
        expect(response.status).to.equal(200);
    });
});
