import {
  BadRequestException,
  Injectable,
  Logger,
  UnauthorizedException,
  ForbiddenException,
} from '@nestjs/common';
import { NotFoundError } from '../common/exceptions';
import { PrismaService } from '../prisma/prisma.service';
import { assertAdminCan } from '../common/admin-access';
import { isLowStock } from './stock/low-stock';
import { Prisma } from '@prisma/client';
import { I18nService } from '../common/i18n';
import { Language } from '../graphql/enums';
import {
  StoreProductFilterInput,
  StoreProductSortInput,
  AddStoreProductInput,
  UpdateStoreProductInput,
  StoreProductMaterialInput,
} from './dto/product.input';

@Injectable()
export class ProductsService {
  private readonly logger = new Logger(ProductsService.name);

  /**
   * Store-product columns that clients may sort by. Values must match the
   * Prisma column names exactly (camelCase); anything else is rejected by
   * buildOrderBy and falls back to newest-first.
   */
  private static readonly SORTABLE_FIELDS = [
    'createdAt',
    'price',
    'name',
    'averageRating',
    'saleCount',
    'viewCount',
  ] as const;

  /**
   * Allowed drift from exactly 100 when summing a composition, so decimal
   * splits like 33.33 + 33.33 + 33.34 are accepted.
   */
  private static readonly COMPOSITION_TOLERANCE = 0.01;

  constructor(
    private readonly prisma: PrismaService,
    private readonly i18nService: I18nService,
  ) {}

  /**
   * Who may publish: an active business EKORU approved whose business type
   * sells products (RETAIL or MIXED), the web wizard's rule. Seller and
   * BusinessProfile belong to ekoru-users, so they are read with raw SQL. A
   * product from anyone else would be hidden anyway (STO-2); this refuses it
   * up front with a clear message. The panel's spreadsheet import (ADM-16)
   * applies it too, in the caller's language.
   */
  async assertCanPublish(
    sellerId: string,
    lang: Language = this.i18nService.getDefaultLanguage(),
  ): Promise<void> {
    const rows = await this.prisma.$queryRaw<
      {
        isActive: boolean;
        approvalStatus: string | null;
        businessType: string | null;
      }[]
    >`SELECT s."isActive",
             bp."approvalStatus"::text AS "approvalStatus",
             bp."businessType"::text   AS "businessType"
        FROM "Seller" s
        LEFT JOIN "BusinessProfile" bp ON bp."sellerId" = s."id"
       WHERE s."id" = ${sellerId}
       LIMIT 1`;
    const seller = rows[0];
    if (
      !seller?.isActive ||
      seller.approvalStatus !== 'APPROVED' ||
      !['RETAIL', 'MIXED'].includes(seller.businessType ?? '')
    ) {
      throw new ForbiddenException(
        this.i18nService.translate('errors.store_publish_forbidden', lang),
      );
    }
  }

  /** How long the hidden-seller list is reused before it is read again. */
  private static readonly HIDDEN_SELLERS_TTL_MS = 30_000;
  private hiddenSellers?: { at: number; ids: string[] };

  /**
   * Sellers whose store products must not be shown or sold (STO-2): inactive
   * accounts (a ban or a deactivation sets `Seller.isActive` false) and
   * anyone who is not a business EKORU approved. Seller and BusinessProfile
   * belong to ekoru-users, so this is raw SQL, limited to sellers who have
   * store products, which keeps the list short.
   *
   * Cached for 30 seconds: every listing needs it, and a ban taking half a
   * minute to reach the catalog is acceptable.
   */
  private async hiddenSellerIds(): Promise<string[]> {
    const now = Date.now();
    if (
      this.hiddenSellers &&
      now - this.hiddenSellers.at < ProductsService.HIDDEN_SELLERS_TTL_MS
    ) {
      return this.hiddenSellers.ids;
    }
    const rows = await this.prisma.$queryRaw<{ sellerId: string }[]>`
      SELECT DISTINCT sp."sellerId"
        FROM "StoreProduct" sp
        JOIN "Seller" s ON s."id" = sp."sellerId"
        LEFT JOIN "BusinessProfile" bp ON bp."sellerId" = s."id"
       WHERE sp."deletedAt" IS NULL
         AND (s."isActive" = false
              OR bp."approvalStatus" IS DISTINCT FROM 'APPROVED')`;
    const ids = rows.map((r) => r.sellerId);
    this.hiddenSellers = { at: now, ids };
    return ids;
  }

  /**
   * Stores whose primary address is in one of `countyIds` and that have a
   * live product, for the `countyIds` filter; undefined when there is no such
   * filter. Seller belongs to ekoru-users, so this is raw SQL, joined to
   * StoreProduct to keep the list to stores that can actually match.
   */
  private async sellersInCounties(
    countyIds?: number[],
  ): Promise<string[] | undefined> {
    if (!countyIds) return undefined;
    if (countyIds.length === 0) return [];
    const rows = await this.prisma.$queryRaw<{ sellerId: string }[]>`
      SELECT DISTINCT sp."sellerId"
        FROM "StoreProduct" sp
        JOIN "Seller" s ON s."id" = sp."sellerId"
       WHERE s."countyId" IN (${Prisma.join(countyIds)})
         AND sp."isActive" = true
         AND sp."deletedAt" IS NULL`;
    return rows.map((r) => r.sellerId);
  }

  /**
   * Get a single store product by ID
   */
  async getProductById(id: number) {
    const product = await this.prisma.storeProduct.findFirst({
      where: {
        id,
        deletedAt: null,
        sellerId: { notIn: await this.hiddenSellerIds() },
      },
      include: {
        storeSubCategory: {
          include: {
            translations: true,
            storeCategory: {
              include: {
                translations: true,
              },
            },
          },
        },
      },
    });

    if (!product) {
      throw new NotFoundError(
        this.i18nService.translate(
          'errors.store_product_not_found',
          this.i18nService.getDefaultLanguage(),
          { id: String(id) },
        ),
      );
    }

    return product;
  }

  /**
   * Batch lookup by ids — used by the transactions subgraph at checkout to read
   * canonical price/offer/stock/seller (never trusting client-supplied amounts).
   * Returns whatever exists (soft-deleted rows excluded); callers detect missing
   * ids by length and read `isActive`/`stock` to reject unavailable listings.
   */
  async getProductsByIds(ids: number[]) {
    if (ids.length === 0) return [];
    // A hidden seller's products come back missing, so checkout refuses them.
    return this.prisma.storeProduct.findMany({
      where: {
        id: { in: ids },
        deletedAt: null,
        sellerId: { notIn: await this.hiddenSellerIds() },
      },
    });
  }

  /**
   * Get all store products with pagination and filters
   */
  async getProducts({
    page,
    pageSize,
    filter,
    sort,
    excludeSellerId,
  }: {
    page: number;
    pageSize: number;
    filter?: StoreProductFilterInput;
    sort?: StoreProductSortInput;
    excludeSellerId?: string;
  }) {
    const skip = (page - 1) * pageSize;
    const where = this.buildWhereClause({
      filter,
      excludeSellerId,
      hidden: await this.hiddenSellerIds(),
      near: await this.sellersInCounties(filter?.countyIds),
    });

    const [products, totalCount] = await Promise.all([
      this.findPage(where, sort, skip, pageSize, {
        storeSubCategory: true,
        materialCompositions: true,
      }),
      this.prisma.storeProduct.count({ where }),
    ]);

    return this.createPaginatedResponse(products, totalCount, page, pageSize);
  }

  /** Most stores the stores row asks for at once. */
  static readonly MAX_STORE_SELLERS = 50;

  /**
   * Businesses with store products the public can see, most products first,
   * for the stores row on /stores. With `categoryId`, only products in that
   * category's active subcategories count, the same rule as
   * getProductsByStoreCategory, so the row and the grid agree. Hidden sellers
   * (STO-2) never appear.
   *
   * With `sellerIds` it counts only those, whatever their place in the list:
   * the app asks for the businesses it is showing (MOB-22).
   */
  async getStoreSellers({
    categoryId,
    sellerIds,
    limit,
  }: {
    categoryId?: number;
    sellerIds?: string[];
    limit: number;
  }): Promise<{ sellerId: string; productCount: number }[]> {
    const take = Math.min(
      Math.max(Math.trunc(sellerIds?.length ?? limit) || 1, 1),
      ProductsService.MAX_STORE_SELLERS,
    );
    const where = this.buildWhereClause({
      hidden: await this.hiddenSellerIds(),
      near: sellerIds,
    });

    if (categoryId !== undefined) {
      const subCategories = await this.prisma.storeSubCategory.findMany({
        where: { storeCategoryId: categoryId, isActive: true },
        select: { id: true },
      });
      if (subCategories.length === 0) return [];
      where.subCategoryId = { in: subCategories.map((sc) => sc.id) };
    }

    const groups = await this.prisma.storeProduct.groupBy({
      by: ['sellerId'],
      where,
      _count: { sellerId: true },
      orderBy: [{ _count: { sellerId: 'desc' } }, { sellerId: 'asc' }],
      take,
    });

    return groups.map((g) => ({
      sellerId: g.sellerId,
      productCount: g._count.sellerId,
    }));
  }

  /**
   * Get store products by seller ID. The owner also gets the paused ones, so
   * their list can show them as drafts: without that a paused product left the
   * list and could never be switched back on (MOB-31). Everyone else sees only
   * what is on sale.
   */
  async getProductsBySeller({
    sellerId,
    page,
    pageSize,
    filter,
    sort,
    ownerView = false,
  }: {
    sellerId: string;
    page: number;
    pageSize: number;
    filter?: StoreProductFilterInput;
    sort?: StoreProductSortInput;
    ownerView?: boolean;
  }) {
    // A hidden seller's shop page is empty.
    if (!ownerView && (await this.hiddenSellerIds()).includes(sellerId)) {
      return this.createPaginatedResponse([], 0, page, pageSize);
    }
    const skip = (page - 1) * pageSize;
    const { isActive, ...filters } = this.buildWhereClause({ filter });
    const where = { ...filters, ...(!ownerView && { isActive }), sellerId };

    const [products, totalCount] = await Promise.all([
      this.findPage(where, sort, skip, pageSize, { storeSubCategory: true }),
      this.prisma.storeProduct.count({ where }),
    ]);

    return this.createPaginatedResponse(products, totalCount, page, pageSize);
  }

  /**
   * Get store products by Store SubCategory ID
   * Returns only products in this specific subcategory
   */
  async getProductsBySubCategory({
    subCategoryId,
    page,
    pageSize,
    filter,
    sort,
    excludeSellerId,
  }: {
    subCategoryId: number;
    page: number;
    pageSize: number;
    filter?: StoreProductFilterInput;
    sort?: StoreProductSortInput;
    excludeSellerId?: string;
  }) {
    const skip = (page - 1) * pageSize;
    const where = {
      ...this.buildWhereClause({
        filter,
        excludeSellerId,
        hidden: await this.hiddenSellerIds(),
        near: await this.sellersInCounties(filter?.countyIds),
      }),
      subCategoryId,
    };

    const [products, totalCount] = await Promise.all([
      this.findPage(where, sort, skip, pageSize, { storeSubCategory: true }),
      this.prisma.storeProduct.count({ where }),
    ]);

    return this.createPaginatedResponse(products, totalCount, page, pageSize);
  }

  /**
   * Get store products by Store Category ID
   * Returns all products from all subcategories under this category
   */
  async getProductsByStoreCategory({
    categoryId,
    page,
    pageSize,
    filter,
    sort,
    excludeSellerId,
  }: {
    categoryId: number;
    page: number;
    pageSize: number;
    filter?: StoreProductFilterInput;
    sort?: StoreProductSortInput;
    excludeSellerId?: string;
  }) {
    // First, get all subcategory IDs under this store category
    const subCategories = await this.prisma.storeSubCategory.findMany({
      where: {
        storeCategoryId: categoryId,
        isActive: true,
      },
      select: {
        id: true,
      },
    });

    const subCategoryIds = subCategories.map((sc) => sc.id);

    if (subCategoryIds.length === 0) {
      return this.createPaginatedResponse([], 0, page, pageSize);
    }

    const skip = (page - 1) * pageSize;
    const where = {
      ...this.buildWhereClause({
        filter,
        excludeSellerId,
        hidden: await this.hiddenSellerIds(),
        near: await this.sellersInCounties(filter?.countyIds),
      }),
      subCategoryId: {
        in: subCategoryIds,
      },
    };

    const [products, totalCount] = await Promise.all([
      this.findPage(where, sort, skip, pageSize, { storeSubCategory: true }),
      this.prisma.storeProduct.count({ where }),
    ]);

    return this.createPaginatedResponse(products, totalCount, page, pageSize);
  }

  /**
   * Get products on offer/sale
   */
  async getProductsOnOffer({
    page,
    pageSize,
    filter,
    sort,
    excludeSellerId,
  }: {
    page: number;
    pageSize: number;
    filter?: StoreProductFilterInput;
    sort?: StoreProductSortInput;
    excludeSellerId?: string;
  }) {
    const skip = (page - 1) * pageSize;
    const where = {
      ...this.buildWhereClause({
        filter,
        excludeSellerId,
        hidden: await this.hiddenSellerIds(),
        near: await this.sellersInCounties(filter?.countyIds),
      }),
      hasOffer: true,
    };

    const [products, totalCount] = await Promise.all([
      this.findPage(where, sort, skip, pageSize, { storeSubCategory: true }),
      this.prisma.storeProduct.count({ where }),
    ]);

    return this.createPaginatedResponse(products, totalCount, page, pageSize);
  }

  /**
   * Add a new product
   */
  async addProduct({
    input,
    sellerId,
  }: {
    input: AddStoreProductInput;
    sellerId?: string;
  }) {
    if (!sellerId) {
      throw new UnauthorizedException(
        this.i18nService.translate(
          'errors.seller_auth_required',
          this.i18nService.getDefaultLanguage(),
        ),
      );
    }

    await this.assertCanPublish(sellerId);

    // Every store product declares what it is made of: two sellers can list
    // the same kind of product in different materials, and the impact figures
    // are computed from this composition.
    await this.assertValidComposition(input.materials);

    // `materials` is a nested relation, not a scalar column, so it must be
    // pulled out of the spread and turned into a nested create.
    const { materials, ...rest } = input;

    const product = await this.prisma.storeProduct.create({
      data: {
        ...rest,
        isLowStock: isLowStock(rest.stock, rest.lowStockThreshold),
        sellerId,
        updatedAt: new Date(),
        materialCompositions: {
          create: materials.map((material) => ({
            materialTypeId: material.materialTypeId,
            percentage: material.percentage,
          })),
        },
      },
      include: {
        storeSubCategory: true,
      },
    });

    return product;
  }

  /**
   * Update an existing product
   */
  async updateProduct({
    input,
    sellerId,
    adminId,
  }: {
    input: UpdateStoreProductInput;
    sellerId?: string;
    adminId?: string;
  }) {
    const lang = this.i18nService.getDefaultLanguage();

    if (!sellerId && !adminId) {
      throw new UnauthorizedException(
        this.i18nService.translate('errors.seller_auth_required', lang),
      );
    }

    const product = await this.prisma.storeProduct.findUnique({
      where: { id: input.id },
    });

    if (!product) {
      throw new NotFoundError(
        this.i18nService.translate('errors.store_product_not_found', lang, {
          id: String(input.id),
        }),
      );
    }

    if (product.sellerId !== sellerId) {
      // Not the owner: only a platform admin with MANAGE_PRODUCTS may act on
      // someone else's product. A bare admin token, a BUSINESS admin's
      // included, is not enough (SEC-8).
      if (!adminId) {
        throw new ForbiddenException(
          this.i18nService.translate('errors.product_update_forbidden', lang),
        );
      }
      await assertAdminCan(this.prisma, adminId, 'MANAGE_PRODUCTS');
    }

    // Pull `materials` out of the spread. When present it fully replaces the
    // existing composition, so it must be complete; when omitted it is left
    // as-is. It can no longer be cleared: a store product always has one.
    if (input.materials != null) {
      await this.assertValidComposition(input.materials);
    }
    const { id, materials, ...data } = input;
    // A restocked product stops being "low"; one edited down starts (MOB-31).
    const stock = data.stock ?? product.stock;
    const threshold =
      data.lowStockThreshold === undefined
        ? product.lowStockThreshold
        : data.lowStockThreshold;
    const updatedProduct = await this.prisma.storeProduct.update({
      where: { id },
      data: {
        ...data,
        isLowStock: isLowStock(stock, threshold),
        updatedAt: new Date(),
        ...(materials && {
          materialCompositions: {
            deleteMany: {},
            create: materials.map((material) => ({
              materialTypeId: material.materialTypeId,
              percentage: material.percentage,
            })),
          },
        }),
      },
      include: {
        storeSubCategory: true,
      },
    });

    return updatedProduct;
  }

  /**
   * Delete a store product (soft delete)
   */
  async deleteProduct({
    id,
    sellerId,
    adminId,
  }: {
    id: number;
    sellerId?: string;
    adminId?: string;
  }) {
    const lang = this.i18nService.getDefaultLanguage();

    if (!sellerId && !adminId) {
      throw new UnauthorizedException(
        this.i18nService.translate('errors.seller_auth_required', lang),
      );
    }

    const product = await this.prisma.storeProduct.findUnique({
      where: { id },
    });

    if (!product) {
      throw new NotFoundError(
        this.i18nService.translate('errors.store_product_not_found', lang, {
          id: String(id),
        }),
      );
    }

    if (product.sellerId !== sellerId) {
      // Not the owner: only a platform admin with MANAGE_PRODUCTS may act on
      // someone else's product. A bare admin token, a BUSINESS admin's
      // included, is not enough (SEC-8).
      if (!adminId) {
        throw new ForbiddenException(
          this.i18nService.translate('errors.product_delete_forbidden', lang),
        );
      }
      await assertAdminCan(this.prisma, adminId, 'MANAGE_PRODUCTS');
    }

    const deletedProduct = await this.prisma.storeProduct.update({
      where: { id },
      data: {
        deletedAt: new Date(),
        isActive: false,
      },
      include: {
        storeSubCategory: true,
      },
    });

    return deletedProduct;
  }

  /**
   * A declared composition must describe the whole product: at least one
   * material, each listed once, percentages adding up to 100, and every
   * material present in MaterialImpactEstimate (otherwise the insert would
   * fail on the foreign key with an opaque error). The spreadsheet import
   * (ADM-16) checks each row with it.
   */
  async assertValidComposition(
    materials: StoreProductMaterialInput[] | undefined,
    lang: Language = this.i18nService.getDefaultLanguage(),
  ) {
    if (!materials?.length) {
      throw new BadRequestException(
        this.i18nService.translate('errors.materials_required', lang),
      );
    }

    const ids = materials.map((m) => m.materialTypeId);
    if (new Set(ids).size !== ids.length) {
      throw new BadRequestException(
        this.i18nService.translate('errors.materials_duplicate', lang),
      );
    }

    const total = materials.reduce((sum, m) => sum + m.percentage, 0);
    if (Math.abs(total - 100) > ProductsService.COMPOSITION_TOLERANCE) {
      throw new BadRequestException(
        this.i18nService.translate('errors.materials_total', lang, {
          total: String(Math.round(total * 100) / 100),
        }),
      );
    }

    const found = await this.prisma.materialImpactEstimate.findMany({
      where: { id: { in: ids } },
      select: { id: true },
    });
    if (found.length !== ids.length) {
      const known = new Set(found.map((m) => m.id));
      throw new BadRequestException(
        this.i18nService.translate('errors.material_not_found', lang, {
          ids: ids.filter((id) => !known.has(id)).join(', '),
        }),
      );
    }
  }

  /**
   * Toggle store product active status
   */
  async toggleProductActive({
    id,
    sellerId,
    adminId,
  }: {
    id: number;
    sellerId?: string;
    adminId?: string;
  }) {
    const lang = this.i18nService.getDefaultLanguage();

    if (!sellerId && !adminId) {
      throw new UnauthorizedException(
        this.i18nService.translate('errors.seller_auth_required', lang),
      );
    }

    const product = await this.prisma.storeProduct.findUnique({
      where: { id },
    });

    if (!product) {
      throw new NotFoundError(
        this.i18nService.translate('errors.store_product_not_found', lang, {
          id: String(id),
        }),
      );
    }

    if (product.sellerId !== sellerId) {
      // Not the owner: only a platform admin with MANAGE_PRODUCTS may act on
      // someone else's product. A bare admin token, a BUSINESS admin's
      // included, is not enough (SEC-8).
      if (!adminId) {
        throw new ForbiddenException(
          this.i18nService.translate('errors.product_modify_forbidden', lang),
        );
      }
      await assertAdminCan(this.prisma, adminId, 'MANAGE_PRODUCTS');
    }

    const updatedProduct = await this.prisma.storeProduct.update({
      where: { id },
      data: {
        isActive: !product.isActive,
        updatedAt: new Date(),
      },
      include: {
        storeSubCategory: true,
      },
    });

    return updatedProduct;
  }

  /**
   * Toggle the current seller's favorite mark on a store product. Idempotent
   * per (product, seller). Returns the product so `isLiked` re-resolves.
   */
  async toggleProductLike({
    storeProductId,
    sellerId,
  }: {
    storeProductId: number;
    sellerId?: string;
  }) {
    const lang = this.i18nService.getDefaultLanguage();

    if (!sellerId) {
      throw new UnauthorizedException(
        this.i18nService.translate('errors.seller_auth_required', lang),
      );
    }

    const product = await this.prisma.storeProduct.findUnique({
      where: { id: storeProductId },
      include: { storeSubCategory: true },
    });

    if (!product || product.deletedAt) {
      throw new NotFoundError(
        this.i18nService.translate('errors.store_product_not_found', lang, {
          id: String(storeProductId),
        }),
      );
    }

    // Toggle the like row and keep the denormalized `likesCount` counter in
    // sync. The count is recomputed from the like rows (not blindly ±1) so it
    // self-heals from any prior drift. Runs in a transaction so a row and its
    // count never diverge, and returns the updated product so the mutation's
    // `likesCount` is fresh (`isLiked` re-resolves per request via its loader).
    return this.prisma.$transaction(async (tx) => {
      const existing = await tx.storeProductLike.findUnique({
        where: { storeProductId_sellerId: { storeProductId, sellerId } },
        select: { id: true },
      });

      if (existing) {
        await tx.storeProductLike.delete({ where: { id: existing.id } });
      } else {
        await tx.storeProductLike.create({
          data: { storeProductId, sellerId },
        });
      }

      const likesCount = await tx.storeProductLike.count({
        where: { storeProductId },
      });

      return tx.storeProduct.update({
        where: { id: storeProductId },
        data: { likesCount },
        include: { storeSubCategory: true },
      });
    });
  }

  /**
   * Paginated list of the current seller's favorite store products. Inactive or
   * soft-deleted products are excluded so unavailable favorites drop off.
   */
  async getMyFavorites({
    sellerId,
    page,
    pageSize,
  }: {
    sellerId?: string;
    page: number;
    pageSize: number;
  }) {
    const lang = this.i18nService.getDefaultLanguage();

    if (!sellerId) {
      throw new UnauthorizedException(
        this.i18nService.translate('errors.seller_auth_required', lang),
      );
    }

    const skip = (page - 1) * pageSize;
    const where = {
      sellerId,
      storeProduct: {
        isActive: true,
        deletedAt: null,
        sellerId: { notIn: await this.hiddenSellerIds() },
      },
    };

    const [likes, totalCount] = await Promise.all([
      this.prisma.storeProductLike.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: pageSize,
        include: { storeProduct: { include: { storeSubCategory: true } } },
      }),
      this.prisma.storeProductLike.count({ where }),
    ]);

    const products = likes.map((like) => like.storeProduct);
    return this.createPaginatedResponse(products, totalCount, page, pageSize);
  }

  /**
   * One page of a listing. A price sort orders by the price the buyer pays,
   * the offer price when there is one, as the cards and the cart show it
   * (WEB-25): ordering by the `price` column listed an $8.000 offer (was
   * $15.000) after a $10.000 product. Prisma can't order by that expression,
   * so a price sort reads the matching ids and prices, orders them here and
   * loads the page. Catalogs are small in the beta; past tens of thousands of
   * products this wants a stored column instead.
   */
  private async findPage(
    where: Prisma.StoreProductWhereInput,
    sort: StoreProductSortInput | undefined,
    skip: number,
    take: number,
    include: Prisma.StoreProductInclude,
  ) {
    if (sort?.field !== 'price') {
      return this.prisma.storeProduct.findMany({
        where,
        orderBy: this.buildOrderBy(sort),
        skip,
        take,
        include,
      });
    }

    const direction = sort.order === 'asc' ? 1 : -1;
    const prices = await this.prisma.storeProduct.findMany({
      where,
      select: { id: true, price: true, hasOffer: true, offerPrice: true },
    });
    const ids = prices
      .sort(
        (a, b) =>
          direction *
            (ProductsService.buyerPrice(a) - ProductsService.buyerPrice(b)) ||
          a.id - b.id,
      )
      .slice(skip, skip + take)
      .map((p) => p.id);
    if (ids.length === 0) return [];

    const rows = await this.prisma.storeProduct.findMany({
      where: { id: { in: ids } },
      include,
    });
    const byId = new Map(rows.map((row) => [row.id, row]));
    return ids.flatMap((id) => byId.get(id) ?? []);
  }

  /** The price a buyer pays: the offer when there is one (the cart's rule). */
  static buyerPrice(p: {
    price: number;
    hasOffer: boolean;
    offerPrice: number | null;
  }): number {
    return p.hasOffer && p.offerPrice !== null && p.offerPrice > 0
      ? p.offerPrice
      : p.price;
  }

  /**
   * Build Prisma orderBy clause from sort input
   */
  private buildOrderBy(
    sort?: StoreProductSortInput,
  ): Prisma.StoreProductOrderByWithRelationInput {
    const order: Prisma.SortOrder = sort?.order === 'asc' ? 'asc' : 'desc';

    // Allowlist of sortable columns. The field must match the Prisma column
    // name exactly (camelCase) — never lower-cased, or camelCase columns like
    // `createdAt` become an invalid `createdat` argument. Unknown/omitted
    // fields fall back to newest-first.
    const field = ProductsService.SORTABLE_FIELDS.find(
      (f) => f === sort?.field,
    );

    if (!field) {
      return { createdAt: 'desc' };
    }

    return { [field]: order } as Prisma.StoreProductOrderByWithRelationInput;
  }

  /**
   * Create paginated response
   */
  private createPaginatedResponse<T>(
    items: T[],
    totalCount: number,
    page: number,
    pageSize: number,
  ) {
    const totalPages = Math.ceil(totalCount / pageSize);
    const hasNextPage = page < totalPages;
    const hasPreviousPage = page > 1;

    return {
      nodes: items,
      pageInfo: {
        currentPage: page,
        totalPages,
        totalCount,
        hasNextPage,
        hasPreviousPage,
        pageSize,
        startCursor: null,
        endCursor: null,
      },
    };
  }
  /**
   * Build Prisma where clause from filter input.
   *
   * When `excludeSellerId` is provided (the authenticated caller), that seller's
   * own store products are hidden from browsing/search results — they remain
   * visible to the seller in their profile via getProductsBySeller.
   */
  private buildWhereClause({
    filter,
    excludeSellerId,
    hidden = [],
    near,
  }: {
    filter?: StoreProductFilterInput;
    excludeSellerId?: string;
    /** Sellers whose products are not shown (`hiddenSellerIds`). */
    hidden?: string[];
    /** Only these sellers (`sellersInCounties`); undefined means anyone. */
    near?: string[];
  }): Prisma.StoreProductWhereInput {
    const where: Prisma.StoreProductWhereInput = {
      isActive: true,
      deletedAt: null,
    };

    const notIn = excludeSellerId ? [...hidden, excludeSellerId] : hidden;
    if (notIn.length || near) {
      where.sellerId = {
        ...(notIn.length ? { notIn } : {}),
        ...(near ? { in: near } : {}),
      };
    }

    if (!filter) {
      return where;
    }

    if (filter.name) {
      where.name = {
        contains: filter.name,
        mode: 'insensitive',
      };
    }

    // Both bounds together: assigning `price` twice kept only the maximum.
    if (filter.minPrice !== undefined || filter.maxPrice !== undefined) {
      where.price = {
        ...(filter.minPrice !== undefined && { gte: filter.minPrice }),
        ...(filter.maxPrice !== undefined && { lte: filter.maxPrice }),
      };
    }

    if (filter.brand) {
      where.brand = {
        contains: filter.brand,
        mode: 'insensitive',
      };
    }

    if (filter.color) {
      where.color = {
        contains: filter.color,
        mode: 'insensitive',
      };
    }

    if (filter.badges && filter.badges.length > 0) {
      where.badges = {
        hasSome: filter.badges,
      };
    }

    if (filter.hasOffer !== undefined) {
      where.hasOffer = filter.hasOffer;
    }

    if (filter.isLowStock !== undefined) {
      where.isLowStock = filter.isLowStock;
    }

    if (filter.subCategoryId !== undefined) {
      where.subCategoryId = filter.subCategoryId;
    }

    if (filter.tags && filter.tags.length > 0) {
      where.tags = {
        hasSome: filter.tags,
      };
    }

    if (filter.minRating !== undefined) {
      where.averageRating = {
        gte: filter.minRating,
      };
    }

    return where;
  }
}
