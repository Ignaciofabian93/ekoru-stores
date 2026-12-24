import {
  Resolver,
  Query,
  Mutation,
  Args,
  ID,
  Int,
  ResolveField,
  ResolveReference,
  Parent,
  Context,
} from '@nestjs/graphql';
import { Logger } from '@nestjs/common';
import { CurrentSeller, CurrentAdmin } from '../common/decorators';
import { NotFoundError } from '../common/exceptions';
import type { GraphQLContext } from '../types';
import { StoreSubCategoryEntity } from '../storeSubCategories/entities';
import { ProductEntity, SellerEntity } from './entities/product.entity';
import { ProductConnectionEntity } from './entities/product-connection.entity';
import { StoreSellerEntity } from './entities/store-seller.entity';
import { EnvironmentalImpactEntity } from './entities/environmental-impact.entity';
import { StoreProductMaterialCompositionEntity } from './entities/store-product-material-composition.entity';
import { ProductsService } from './products.service';
import { MaterialService } from '../services/material.service';
import {
  StoreProductFilterInput,
  StoreProductSortInput,
  AddStoreProductInput,
  UpdateStoreProductInput,
} from './dto/product.input';

@Resolver(() => ProductEntity)
export class ProductsResolver {
  private readonly logger = new Logger(ProductsResolver.name);

  constructor(
    private readonly productsService: ProductsService,
    private readonly materialService: MaterialService,
  ) {}

  @Query(() => ProductEntity, { nullable: true, name: 'getStoreProductById' })
  async getProductById(@Args('id', { type: () => ID }) id: string) {
    return this.productsService.getProductById(Number(id));
  }

  /**
   * Batch price/seller/stock lookup for checkout (called by the transactions
   * subgraph). Plain list query — the caller matches results to requested ids.
   */
  @Query(() => [StoreSellerEntity], {
    name: 'getStoreSellers',
    description:
      'Businesses with visible store products, most products first, for the ' +
      'stores row on /stores. With categoryId, only those selling in that ' +
      'store category. With sellerIds, only those sellers, and limit does ' +
      'not apply. Public.',
  })
  async getStoreSellers(
    @Args('categoryId', { type: () => ID, nullable: true }) categoryId?: string,
    @Args('limit', { type: () => Int, defaultValue: 24 }) limit: number = 24,
    @Args('sellerIds', { type: () => [ID], nullable: true })
    sellerIds?: string[],
  ): Promise<StoreSellerEntity[]> {
    const id = categoryId ? Number(categoryId) : undefined;
    if (id !== undefined && !Number.isInteger(id)) return [];
    const rows = await this.productsService.getStoreSellers({
      categoryId: id,
      sellerIds,
      limit,
    });
    return rows.map((row) => ({
      ...row,
      seller: { __typename: 'Seller', id: row.sellerId },
    }));
  }

  @Query(() => [ProductEntity], { name: 'storeProductsByIds' })
  async storeProductsByIds(@Args('ids', { type: () => [Int] }) ids: number[]) {
    return this.productsService.getProductsByIds(ids);
  }

  @Query(() => ProductConnectionEntity, {
    nullable: true,
    name: 'getStoreProducts',
  })
  async getProducts(
    @Args('page', { type: () => Int, defaultValue: 1 }) page: number,
    @Args('pageSize', { type: () => Int, defaultValue: 10 }) pageSize: number,
    @CurrentSeller() currentSellerId?: string,
    @Args('filter', { type: () => StoreProductFilterInput, nullable: true })
    filter?: StoreProductFilterInput,
    @Args('sort', { type: () => StoreProductSortInput, nullable: true })
    sort?: StoreProductSortInput,
  ) {
    return this.productsService.getProducts({
      page,
      pageSize,
      filter,
      sort,
      excludeSellerId: currentSellerId,
    });
  }

  @Query(() => ProductConnectionEntity, {
    nullable: true,
    name: 'getStoreProductsBySeller',
  })
  async getProductsBySeller(
    @Args('sellerId', { type: () => ID }) sellerId: string,
    @Args('page', { type: () => Int, defaultValue: 1 }) page: number,
    @Args('pageSize', { type: () => Int, defaultValue: 10 }) pageSize: number,
    @CurrentSeller() currentSellerId?: string,
    @Args('filter', { type: () => StoreProductFilterInput, nullable: true })
    filter?: StoreProductFilterInput,
    @Args('sort', { type: () => StoreProductSortInput, nullable: true })
    sort?: StoreProductSortInput,
  ) {
    return this.productsService.getProductsBySeller({
      sellerId,
      page,
      pageSize,
      filter,
      sort,
      ownerView: !!currentSellerId && currentSellerId === sellerId,
    });
  }

  @Query(() => ProductConnectionEntity, {
    nullable: true,
    name: 'getStoreProductsBySubCategory',
  })
  async getProductsBySubCategory(
    @Args('subCategoryId', { type: () => ID }) subCategoryId: string,
    @Args('page', { type: () => Int, defaultValue: 1 }) page: number,
    @Args('pageSize', { type: () => Int, defaultValue: 10 }) pageSize: number,
    @CurrentSeller() currentSellerId?: string,
    @Args('filter', { type: () => StoreProductFilterInput, nullable: true })
    filter?: StoreProductFilterInput,
    @Args('sort', { type: () => StoreProductSortInput, nullable: true })
    sort?: StoreProductSortInput,
  ) {
    return this.productsService.getProductsBySubCategory({
      subCategoryId: Number(subCategoryId),
      page,
      pageSize,
      filter,
      sort,
      excludeSellerId: currentSellerId,
    });
  }

  /**
   * Get products by Store Category
   * Returns all products from all subcategories under this store category
   * Example: "Electronics" store category → phones, tablets, laptops, etc.
   */
  @Query(() => ProductConnectionEntity, {
    nullable: true,
    name: 'getProductsByStoreCategory',
  })
  async getProductsByStoreCategory(
    @Args('categoryId', { type: () => ID })
    categoryId: string,
    @Args('page', { type: () => Int, defaultValue: 1 }) page: number,
    @Args('pageSize', { type: () => Int, defaultValue: 10 }) pageSize: number,
    @CurrentSeller() currentSellerId?: string,
    @Args('filter', { type: () => StoreProductFilterInput, nullable: true })
    filter?: StoreProductFilterInput,
    @Args('sort', { type: () => StoreProductSortInput, nullable: true })
    sort?: StoreProductSortInput,
  ) {
    return this.productsService.getProductsByStoreCategory({
      categoryId: Number(categoryId),
      page,
      pageSize,
      filter,
      sort,
      excludeSellerId: currentSellerId,
    });
  }

  @Query(() => ProductConnectionEntity, {
    nullable: true,
    name: 'getProductsOnOffer',
  })
  async getProductsOnOffer(
    @Args('page', { type: () => Int, defaultValue: 1 }) page: number,
    @Args('pageSize', { type: () => Int, defaultValue: 10 }) pageSize: number,
    @CurrentSeller() currentSellerId?: string,
    @Args('filter', { type: () => StoreProductFilterInput, nullable: true })
    filter?: StoreProductFilterInput,
    @Args('sort', { type: () => StoreProductSortInput, nullable: true })
    sort?: StoreProductSortInput,
  ) {
    return this.productsService.getProductsOnOffer({
      page,
      pageSize,
      filter,
      sort,
      excludeSellerId: currentSellerId,
    });
  }

  @Mutation(() => ProductEntity, { nullable: true, name: 'addStoreProduct' })
  async addProduct(
    @Args('input') input: AddStoreProductInput,
    @CurrentSeller() sellerId?: string,
  ) {
    return this.productsService.addProduct({ input, sellerId });
  }

  @Mutation(() => ProductEntity, { nullable: true, name: 'updateStoreProduct' })
  async updateProduct(
    @Args('input') input: UpdateStoreProductInput,
    @CurrentSeller() sellerId?: string,
    @CurrentAdmin() adminId?: string,
  ) {
    return this.productsService.updateProduct({ input, sellerId, adminId });
  }

  @Mutation(() => ProductEntity, { nullable: true, name: 'deleteStoreProduct' })
  async deleteProduct(
    @Args('id', { type: () => ID }) id: string,
    @CurrentSeller() sellerId?: string,
    @CurrentAdmin() adminId?: string,
  ) {
    return this.productsService.deleteProduct({
      id: Number(id),
      sellerId,
      adminId,
    });
  }

  @Mutation(() => ProductEntity, {
    nullable: true,
    name: 'toggleStoreProductActive',
  })
  async toggleProductActive(
    @Args('id', { type: () => ID }) id: string,
    @CurrentSeller() sellerId?: string,
    @CurrentAdmin() adminId?: string,
  ) {
    return this.productsService.toggleProductActive({
      id: Number(id),
      sellerId,
      adminId,
    });
  }

  @Query(() => ProductConnectionEntity, {
    nullable: true,
    name: 'getMyFavoriteStoreProducts',
    description: "The current seller's favorited store products (paginated).",
  })
  async getMyFavoriteStoreProducts(
    @CurrentSeller() sellerId: string,
    @Args('page', { type: () => Int, defaultValue: 1 }) page: number,
    @Args('pageSize', { type: () => Int, defaultValue: 12 }) pageSize: number,
  ) {
    return this.productsService.getMyFavorites({ sellerId, page, pageSize });
  }

  @Mutation(() => ProductEntity, {
    nullable: true,
    name: 'toggleStoreProductLike',
  })
  async toggleStoreProductLike(
    @Args('storeProductId', { type: () => ID }) storeProductId: string,
    @CurrentSeller() sellerId?: string,
  ) {
    return this.productsService.toggleProductLike({
      storeProductId: Number(storeProductId),
      sellerId,
    });
  }

  /**
   * Federation entity resolver: hydrates a StoreProduct that another subgraph
   * referenced by key alone (e.g. a hit from ekoru-search). Without it the
   * gateway can only hand back the id and every other field resolves to null.
   */
  @ResolveReference()
  async resolveReference(reference: { __typename: string; id: number }) {
    // A search hit for a product that is gone or whose seller is hidden
    // resolves to null instead of failing the whole search response.
    try {
      return await this.productsService.getProductById(Number(reference.id));
    } catch (error) {
      if (error instanceof NotFoundError) return null;
      throw error;
    }
  }

  // Field resolvers
  @ResolveField(() => Boolean, {
    description: 'Whether the current seller has favorited this store product',
  })
  async isLiked(
    @Parent() product: ProductEntity,
    @Context() ctx: GraphQLContext,
  ): Promise<boolean> {
    return ctx.loaders.storeProductLikedByMe.load(product.id);
  }

  @ResolveField(() => StoreSubCategoryEntity, { nullable: true })
  storeSubCategory(@Parent() product: ProductEntity) {
    if (product.storeSubCategory) {
      return product.storeSubCategory;
    }
    return null;
  }

  @ResolveField(() => SellerEntity, { nullable: true })
  seller(@Parent() product: ProductEntity) {
    if (product.seller) {
      return product.seller;
    }
    // Return a reference for Apollo Federation
    return { __typename: 'Seller', id: product.sellerId };
  }

  @ResolveField(() => [StoreProductMaterialCompositionEntity], {
    description: "The product's declared material composition, localized.",
  })
  async materials(
    @Parent() product: ProductEntity,
    @Context() ctx: GraphQLContext,
  ): Promise<StoreProductMaterialCompositionEntity[]> {
    return this.materialService.getProductComposition(product.id, ctx.language);
  }

  /**
   * Always null (STO-4, decision D3). The per-kg constants measure what reuse
   * saves; a store product is new, so a "saved" figure would be a claim the
   * purchase never earns. Clients show `materials` instead. Kept, deprecated,
   * so clients that still ask get null rather than a schema error.
   */
  @ResolveField(() => EnvironmentalImpactEntity, { nullable: true })
  environmentalImpact(): EnvironmentalImpactEntity | null {
    return null;
  }
}

/**
 * Seller Reference Resolver for Apollo Federation
 * This allows the gateway to resolve Seller entities from the users subgraph
 */
@Resolver(() => SellerEntity)
export class SellerReferenceResolver {
  @ResolveReference()
  resolveReference(reference: { __typename: string; id: string }) {
    // Return the reference as-is. The users subgraph will resolve the full entity
    return reference;
  }
}
