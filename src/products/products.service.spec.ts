import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { ProductsService } from './products.service';
import { PrismaService } from '../prisma/prisma.service';
import { I18nService } from '../common/i18n';
import {
  AddStoreProductInput,
  UpdateStoreProductInput,
} from './dto/product.input';

describe('ProductsService', () => {
  let prisma: {
    $queryRaw: jest.Mock;
    storeProduct: Record<string, jest.Mock>;
    storeSubCategory: { findMany: jest.Mock };
    materialImpactEstimate: { findMany: jest.Mock };
  };
  let service: ProductsService;

  // The raw SQL calls this service makes: the hidden-seller list, the stores
  // in a set of counties and, for admins, the Admin row (SEC-8).
  const hidden: { sellerId: string }[] = [];
  const near: { sellerId: string }[] = [];
  let adminRow: Record<string, unknown> | null = null;
  let publisher: Record<string, unknown>[] = [];

  beforeEach(() => {
    hidden.length = 0;
    near.length = 0;
    adminRow = null;
    publisher = [
      { isActive: true, approvalStatus: 'APPROVED', businessType: 'RETAIL' },
    ];
    prisma = {
      $queryRaw: jest.fn((strings: TemplateStringsArray) => {
        const sql = strings.join('?');
        if (sql.includes('FROM "Admin"')) {
          return Promise.resolve(adminRow ? [adminRow] : []);
        }
        if (sql.includes('"countyId"')) {
          return Promise.resolve(near);
        }
        if (
          sql.includes('LEFT JOIN "BusinessProfile"') &&
          !sql.includes('"StoreProduct"')
        ) {
          return Promise.resolve(publisher);
        }
        return Promise.resolve(hidden);
      }),
      storeProduct: {
        findFirst: jest.fn(),
        findUnique: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
        create: jest.fn().mockResolvedValue({ id: 1 }),
        update: jest.fn().mockResolvedValue({ id: 1 }),
        groupBy: jest.fn().mockResolvedValue([]),
      },
      storeSubCategory: { findMany: jest.fn().mockResolvedValue([]) },
      materialImpactEstimate: { findMany: jest.fn() },
    };
    const i18n = {
      getDefaultLanguage: () => 'ES',
      translate: (key: string) => key,
    } as unknown as I18nService;
    service = new ProductsService(prisma as unknown as PrismaService, i18n);
  });

  describe('composition (every store product declares what it is made of)', () => {
    const base = {
      name: 'Polera',
      description: 'Algodón',
      stock: 3,
      price: 9990,
      subCategoryId: 1,
    } as unknown as AddStoreProductInput;
    const add = (materials: { materialTypeId: number; percentage: number }[]) =>
      service.addProduct({
        input: { ...base, materials } as AddStoreProductInput,
        sellerId: 'seller-1',
      });

    it('accepts a composition that adds up to 100% (with rounding slack)', async () => {
      prisma.materialImpactEstimate.findMany.mockResolvedValue([
        { id: 1 },
        { id: 2 },
        { id: 3 },
      ]);
      await expect(
        add([
          { materialTypeId: 1, percentage: 33.33 },
          { materialTypeId: 2, percentage: 33.33 },
          { materialTypeId: 3, percentage: 33.34 },
        ]),
      ).resolves.toBeDefined();
    });

    it.each([
      ['no materials', []],
      [
        'a material listed twice',
        [
          { materialTypeId: 1, percentage: 50 },
          { materialTypeId: 1, percentage: 50 },
        ],
      ],
      ['a total of 90%', [{ materialTypeId: 1, percentage: 90 }]],
    ])('refuses %s', async (_label, materials) => {
      await expect(add(materials)).rejects.toBeInstanceOf(BadRequestException);
      expect(prisma.storeProduct.create).not.toHaveBeenCalled();
    });

    it.each([
      [
        'a business EKORU has not approved',
        [{ isActive: true, approvalStatus: 'PENDING', businessType: 'RETAIL' }],
      ],
      [
        'a services-only business',
        [
          {
            isActive: true,
            approvalStatus: 'APPROVED',
            businessType: 'SERVICES',
          },
        ],
      ],
      [
        'a banned or deactivated account',
        [
          {
            isActive: false,
            approvalStatus: 'APPROVED',
            businessType: 'MIXED',
          },
        ],
      ],
      [
        'a person account',
        [{ isActive: true, approvalStatus: null, businessType: null }],
      ],
    ])('refuses publishing from %s', async (_label, rows) => {
      publisher = rows;
      await expect(
        add([{ materialTypeId: 1, percentage: 100 }]),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(prisma.storeProduct.create).not.toHaveBeenCalled();
    });

    it('refuses an unknown material', async () => {
      prisma.materialImpactEstimate.findMany.mockResolvedValue([]);
      await expect(
        add([{ materialTypeId: 404, percentage: 100 }]),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('low stock flag (MOB-31)', () => {
    const flagAfter = async (
      saved: { stock: number; lowStockThreshold: number | null },
      input: { stock?: number; lowStockThreshold?: number | null },
    ) => {
      prisma.storeProduct.findUnique.mockResolvedValue({
        id: 1,
        sellerId: 'seller-1',
        ...saved,
      });
      await service.updateProduct({
        input: { id: 1, ...input } as UpdateStoreProductInput,
        sellerId: 'seller-1',
      });
      return prisma.storeProduct.update.mock.lastCall![0].data.isLowStock;
    };

    it('follows the stock and the alert level an edit leaves', async () => {
      const soldOut = { stock: 0, lowStockThreshold: 5 };
      await expect(flagAfter(soldOut, { stock: 50 })).resolves.toBe(false);
      await expect(flagAfter(soldOut, {})).resolves.toBe(true);

      const plenty = { stock: 8, lowStockThreshold: 5 };
      await expect(flagAfter(plenty, { stock: 3 })).resolves.toBe(true);
      await expect(flagAfter(plenty, { lowStockThreshold: 10 })).resolves.toBe(
        true,
      );
      await expect(
        flagAfter(plenty, { stock: 3, lowStockThreshold: null }),
      ).resolves.toBe(false);
    });
  });

  describe('hidden sellers (STO-2)', () => {
    it("keeps a hidden seller's products out of listings, with the viewer's own excluded too", async () => {
      hidden.push({ sellerId: 'banned-1' });
      await service.getProducts({
        page: 1,
        pageSize: 10,
        excludeSellerId: 'me',
      });
      const where = prisma.storeProduct.findMany.mock.calls[0][0].where;
      expect(where.sellerId).toEqual({ notIn: ['banned-1', 'me'] });
    });

    it('keeps only stores located in the given counties, hidden ones still out', async () => {
      hidden.push({ sellerId: 'banned-1' });
      near.push({ sellerId: 'near-1' }, { sellerId: 'banned-1' });
      await service.getProducts({
        page: 1,
        pageSize: 10,
        filter: { countyIds: [10, 11] },
      });
      const where = prisma.storeProduct.findMany.mock.calls[0][0].where;
      expect(where.sellerId).toEqual({
        notIn: ['banned-1'],
        in: ['near-1', 'banned-1'],
      });
    });

    it('matches no store for an empty county list', async () => {
      await service.getProductsOnOffer({
        page: 1,
        pageSize: 10,
        filter: { countyIds: [] },
      });
      const where = prisma.storeProduct.findMany.mock.calls[0][0].where;
      expect(where.sellerId).toEqual({ in: [] });
    });

    it("keeps them out of checkout's product lookup", async () => {
      hidden.push({ sellerId: 'banned-1' });
      await service.getProductsByIds([1, 2]);
      expect(prisma.storeProduct.findMany.mock.calls[0][0].where).toEqual({
        id: { in: [1, 2] },
        deletedAt: null,
        sellerId: { notIn: ['banned-1'] },
      });
    });

    it("shows a hidden seller's shop as empty", async () => {
      hidden.push({ sellerId: 'banned-1' });
      const page = await service.getProductsBySeller({
        sellerId: 'banned-1',
        page: 1,
        pageSize: 10,
      });
      expect(page.nodes).toEqual([]);
      expect(prisma.storeProduct.findMany).not.toHaveBeenCalled();
    });

    it('lists paused products only for their owner (MOB-31)', async () => {
      const list = (ownerView: boolean) =>
        service.getProductsBySeller({
          sellerId: 'shop-1',
          page: 1,
          pageSize: 10,
          ownerView,
        });
      const lastWhere = () =>
        prisma.storeProduct.findMany.mock.lastCall![0].where;

      await list(true);
      expect(lastWhere()).toEqual({ sellerId: 'shop-1', deletedAt: null });
      await list(false);
      expect(lastWhere()).toEqual({
        sellerId: 'shop-1',
        deletedAt: null,
        isActive: true,
      });

      // An owner whose account is paused still manages their products.
      hidden.push({ sellerId: 'shop-1' });
      await list(true);
      expect(lastWhere()).toEqual({ sellerId: 'shop-1', deletedAt: null });
    });

    it('treats a hidden or deleted product page as not found', async () => {
      hidden.push({ sellerId: 'banned-1' });
      prisma.storeProduct.findFirst.mockResolvedValue(null);
      // NOT_FOUND, not Nest's NotFoundException: the Apollo driver turns a
      // 404 into INTERNAL_SERVER_ERROR, which the gateway hides and alerts on.
      await expect(service.getProductById(5)).rejects.toMatchObject({
        extensions: { code: 'NOT_FOUND' },
      });
      expect(prisma.storeProduct.findFirst.mock.calls[0][0].where).toEqual({
        id: 5,
        deletedAt: null,
        sellerId: { notIn: ['banned-1'] },
      });
    });

    it('reads the hidden list once per 30 seconds, not per query', async () => {
      await service.getProducts({ page: 1, pageSize: 10 });
      await service.getProducts({ page: 2, pageSize: 10 });
      expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    });
  });

  it('filters a price range by both bounds', async () => {
    await service.getProducts({
      page: 1,
      pageSize: 10,
      filter: { minPrice: 1000, maxPrice: 5000 },
    });
    expect(prisma.storeProduct.findMany.mock.calls[0][0].where.price).toEqual({
      gte: 1000,
      lte: 5000,
    });
  });

  describe('price sort by the price the buyer pays (WEB-25)', () => {
    // Staging's case: "Test producto 2" is $8.000 on offer ($15.000 before).
    const prices = [
      { id: 1, price: 10_000, hasOffer: false, offerPrice: null },
      { id: 2, price: 15_000, hasOffer: true, offerPrice: 8_000 },
      { id: 3, price: 12_000, hasOffer: false, offerPrice: null },
      // An offer flag without a usable price keeps the list price, as the cart does.
      { id: 4, price: 9_000, hasOffer: true, offerPrice: null },
    ];

    beforeEach(() => {
      prisma.storeProduct.findMany.mockImplementation(
        (args: { select?: unknown; where: { id?: { in: number[] } } }) =>
          Promise.resolve(
            args.select
              ? prices
              : // The page load returns rows in any order; the service restores it.
                [...(args.where.id?.in ?? [])]
                  .reverse()
                  .map((id) => ({ id, name: `p${id}` })),
          ),
      );
    });

    it('lists $8.000 on offer before $10.000, low to high', async () => {
      const page = await service.getProducts({
        page: 1,
        pageSize: 10,
        sort: { field: 'price', order: 'asc' },
      });
      expect(page.nodes.map((p: { id: number }) => p.id)).toEqual([2, 4, 1, 3]);
    });

    it('high to low, paged after ordering', async () => {
      const page = await service.getProductsOnOffer({
        page: 2,
        pageSize: 2,
        sort: { field: 'price', order: 'desc' },
      });
      // Order: 3 (12.000), 1 (10.000), 4 (9.000), 2 (8.000); page 2 is 4, 2.
      expect(page.nodes.map((p: { id: number }) => p.id)).toEqual([4, 2]);
      const pageLoad = prisma.storeProduct.findMany.mock.calls[1][0];
      expect(pageLoad.where).toEqual({ id: { in: [4, 2] } });
      expect(pageLoad.include).toEqual({ storeSubCategory: true });
    });

    it('keeps other sorts in the database', async () => {
      await service.getProducts({
        page: 1,
        pageSize: 10,
        sort: { field: 'name', order: 'asc' },
      });
      expect(prisma.storeProduct.findMany).toHaveBeenCalledTimes(1);
      expect(prisma.storeProduct.findMany.mock.calls[0][0].orderBy).toEqual({
        name: 'asc',
      });
    });
  });

  describe('stores row (getStoreSellers)', () => {
    it('counts visible products per seller, most first, without hidden sellers', async () => {
      hidden.push({ sellerId: 'banned' });
      prisma.storeProduct.groupBy.mockResolvedValue([
        { sellerId: 's1', _count: { sellerId: 7 } },
        { sellerId: 's2', _count: { sellerId: 2 } },
      ]);

      await expect(service.getStoreSellers({ limit: 24 })).resolves.toEqual([
        { sellerId: 's1', productCount: 7 },
        { sellerId: 's2', productCount: 2 },
      ]);

      const args = prisma.storeProduct.groupBy.mock.calls[0][0];
      expect(args.by).toEqual(['sellerId']);
      expect(args.where).toMatchObject({
        isActive: true,
        deletedAt: null,
        sellerId: { notIn: ['banned'] },
      });
      expect(args.where.subCategoryId).toBeUndefined();
      expect(args.orderBy[0]).toEqual({ _count: { sellerId: 'desc' } });
      expect(args.take).toBe(24);
    });

    it("counts only the category's active subcategories, like the product grid", async () => {
      prisma.storeSubCategory.findMany.mockResolvedValue([
        { id: 4 },
        { id: 9 },
      ]);

      await service.getStoreSellers({ categoryId: 3, limit: 24 });

      expect(prisma.storeSubCategory.findMany).toHaveBeenCalledWith({
        where: { storeCategoryId: 3, isActive: true },
        select: { id: true },
      });
      expect(
        prisma.storeProduct.groupBy.mock.calls[0][0].where.subCategoryId,
      ).toEqual({
        in: [4, 9],
      });
    });

    it('returns nothing for a category without active subcategories', async () => {
      await expect(
        service.getStoreSellers({ categoryId: 3, limit: 24 }),
      ).resolves.toEqual([]);
      expect(prisma.storeProduct.groupBy).not.toHaveBeenCalled();
    });

    it('counts the given sellers whatever the limit, but not a hidden one (MOB-22)', async () => {
      hidden.push({ sellerId: 'banned' });
      const sellerIds = ['s1', 's2', 'banned'];
      await service.getStoreSellers({ sellerIds, limit: 1 });

      const args = prisma.storeProduct.groupBy.mock.calls[0][0];
      expect(args.where.sellerId).toEqual({
        in: sellerIds,
        notIn: ['banned'],
      });
      expect(args.take).toBe(3);
    });

    it('keeps the limit between 1 and 50', async () => {
      await service.getStoreSellers({ limit: 500 });
      await service.getStoreSellers({ limit: 0 });
      expect(prisma.storeProduct.groupBy.mock.calls[0][0].take).toBe(50);
      expect(prisma.storeProduct.groupBy.mock.calls[1][0].take).toBe(1);
    });
  });

  describe('ownership (SEC-8)', () => {
    beforeEach(() => {
      prisma.storeProduct.findUnique.mockResolvedValue({
        id: 1,
        sellerId: 'owner',
        isActive: true,
      });
    });

    it('lets the owner toggle their product', async () => {
      await expect(
        service.toggleProductActive({ id: 1, sellerId: 'owner' }),
      ).resolves.toBeDefined();
    });

    it('refuses another seller', async () => {
      await expect(
        service.toggleProductActive({ id: 1, sellerId: 'someone' }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(prisma.storeProduct.update).not.toHaveBeenCalled();
    });

    it('refuses a business admin, even one holding MANAGE_PRODUCTS', async () => {
      adminRow = {
        adminType: 'BUSINESS',
        role: 'SUPER_ADMIN',
        permissions: ['MANAGE_PRODUCTS'],
        isActive: true,
        sellerId: 'someone',
      };
      await expect(
        service.deleteProduct({ id: 1, adminId: 'a1' }),
      ).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
      expect(prisma.storeProduct.update).not.toHaveBeenCalled();
    });

    it('lets a platform admin with MANAGE_PRODUCTS act on any product', async () => {
      adminRow = {
        adminType: 'PLATFORM',
        role: 'MODERATOR',
        permissions: ['MANAGE_PRODUCTS'],
        isActive: true,
        sellerId: null,
      };
      await expect(
        service.deleteProduct({ id: 1, adminId: 'a1' }),
      ).resolves.toBeDefined();
    });
  });
});
