
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import request from 'supertest';

import { AppModule } from '../src/app.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';

process.env.JWT_SECRET ??= 'kavyo-basket-discovery-e2e-secret';

const PRODUCT_ID = '1bca6514-f639-4da9-8943-e0064ff7b217';
const PASSWORD = 'TestPassword123';

describe('Saved basket discovery (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;

  const unique = `${Date.now()}-${process.pid}`;
  const ownerEmail = `basket-discovery-owner-${unique}@kavyo.ca`;
  const otherEmail = `basket-discovery-other-${unique}@kavyo.ca`;

  async function registerAndLogin(email: string) {
    await request(app.getHttpServer())
      .post('/auth/register')
      .send({
        email,
        password: PASSWORD,
        firstName: 'Basket',
        lastName: 'Tester',
      })
      .expect(201);

    const response = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ email, password: PASSWORD })
      .expect(200);

    return response.body.accessToken as string;
  }

  beforeAll(async () => {
    const moduleFixture: TestingModule =
      await Test.createTestingModule({
        imports: [AppModule],
      }).compile();

    app = moduleFixture.createNestApplication();

    app.useGlobalPipes(new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }));

    prisma = moduleFixture.get<PrismaService>(PrismaService);
    await app.init();
  });

  afterAll(async () => {
    await prisma.user.deleteMany({
      where: {
        email: { in: [ownerEmail, otherEmail] },
      },
    });

    await app.close();
  });

  it('discovers saved baskets and isolates them by user', async () => {
    await request(app.getHttpServer())
      .get('/baskets')
      .expect(401);

    const ownerToken = await registerAndLogin(ownerEmail);
    const otherToken = await registerAndLogin(otherEmail);

    const empty = await request(app.getHttpServer())
      .get('/baskets')
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(200);

    expect(empty.body).toEqual([]);

    const created = await request(app.getHttpServer())
      .post('/baskets')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ postalCode: 'T3M 1T4' })
      .expect(201);

    const basketId = created.body.id;

    await request(app.getHttpServer())
      .post(`/baskets/${basketId}/items`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ productId: PRODUCT_ID, quantity: 2 })
      .expect(201);

    const listing = await request(app.getHttpServer())
      .get('/baskets')
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(200);

    expect(listing.body).toHaveLength(1);
    expect(listing.body[0].id).toBe(basketId);
    expect(listing.body[0].postalCode).toBe('T3M1T4');
    expect(listing.body[0].itemCount).toBe(1);
    expect(listing.body[0].items[0].productId).toBe(PRODUCT_ID);
    expect(listing.body[0].items[0].quantity).toBe(2);

    await request(app.getHttpServer())
      .get(`/baskets/${basketId}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(200);

    const otherListing = await request(app.getHttpServer())
      .get('/baskets')
      .set('Authorization', `Bearer ${otherToken}`)
      .expect(200);

    expect(otherListing.body).toEqual([]);

    await request(app.getHttpServer())
      .get(`/baskets/${basketId}`)
      .set('Authorization', `Bearer ${otherToken}`)
      .expect(404);
  });
});
