import { Request, Response } from 'express';
import type { Express } from 'express';
import swaggerUi from 'swagger-ui-express';

// ---------------------------------------------------------------------------
// OpenAPI 3.0 Specification for Rentars API
//
// SOURCE OF TRUTH
// ---------------
// This file is the single source of truth for the published OpenAPI document.
// The route tree, validators and controllers are expected to match it. To keep
// the published document in sync with the actual routes:
//
//   * `npm run openapi:generate`  -> regenerates `openapi.json` from this spec
//   * `npm run openapi:validate`  -> validates the spec (structure + refs)
//   * `npm run openapi:drift`     -> compares registered routes against the spec
//
// CI runs the validation + drift check and rejects malformed or outdated spec
// output. See `scripts/openapi.ts` for the entry points.
// ---------------------------------------------------------------------------

export const OPENAPI_SPEC_VERSION = '1.0.0';

/**
 * Shared query parameter definitions reused across paginated endpoints.
 * Cursor pagination is the preferred mechanism; `page`/`limit` remain
 * supported for backwards compatibility.
 */
const cursorPaginationParameters = [
  {
    name: 'cursor',
    in: 'query',
    required: false,
    description:
      'Opaque cursor returned as `nextCursor` by the previous page. ' +
      'Prefer cursor pagination over `page`/`limit`.',
    schema: { type: 'string' },
  },
  {
    name: 'limit',
    in: 'query',
    required: false,
    description: 'Maximum number of items to return per page.',
    schema: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
  },
];

/**
 * Idempotency header accepted by mutating endpoints. Clients may send the
 * same key on retries to guarantee at-most-once side effects.
 */
const idempotencyHeaderParameter = {
  name: 'Idempotency-Key',
  in: 'header',
  required: false,
  description:
    'Client-generated idempotency key (UUID recommended). Repeating a request ' +
    'with the same key returns the original response instead of re-executing ' +
    'the operation.',
  schema: { type: 'string', maxLength: 255 },
};

export const openApiSpec = {
  openapi: '3.0.0',
  info: {
    title: 'Rentars API',
    version: OPENAPI_SPEC_VERSION,
    description:
      'Backend API for Rentars — decentralized P2P rental platform on Stellar blockchain.\n\n' +
      '## Authentication\n' +
      'Most endpoints require a JWT bearer token obtained from `/auth/login` or ' +
      '`/auth/register`. Wallet-based flows may additionally supply the ' +
      '`X-Wallet-Address` header.\n\n' +
      '## Pagination\n' +
      'List endpoints support cursor pagination via `cursor` and `limit`. ' +
      'Responses include `nextCursor` (null when there are no more pages). ' +
      'Legacy `page`/`limit` parameters remain supported where documented.\n\n' +
      '## Idempotency\n' +
      'Mutating endpoints accept an `Idempotency-Key` header. Retrying a request ' +
      'with the same key returns the original response.\n\n' +
      '## Errors\n' +
      'All errors use the shared `Error` schema (`error`, `message`, `statusCode`). ' +
      'Validation failures use the `ValidationError` schema with a `details` array.\n\n' +
      '## Deprecations\n' +
      'Deprecated operations are marked with `deprecated: true` and include ' +
      '`x-sunset` (ISO-8601 date) and `x-replacement` metadata.',
    contact: {
      name: 'Rentars Team',
      email: 'contact@rentars.io',
    },
    license: {
      name: 'Apache-2.0',
      url: 'https://www.apache.org/licenses/LICENSE-2.0',
    },
  },
  servers: [
    {
      url: 'http://localhost:3000',
      description: 'Local development server',
    },
    {
      url: 'https://api.rentars.io',
      description: 'Production server',
    },
  ],
  tags: [
    { name: 'Health', description: 'Service health and readiness' },
    { name: 'Authentication', description: 'User registration and login' },
    { name: 'Properties', description: 'Property listings' },
    { name: 'Bookings', description: 'Booking lifecycle and escrow' },
    { name: 'Locations', description: 'Searchable locations' },
    { name: 'Reviews', description: 'Property reviews and moderation' },
    { name: 'Wishlists', description: 'User wishlists' },
    { name: 'Notifications', description: 'User notifications and preferences' },
    { name: 'Calendar', description: 'Availability, pricing and calendar events' },
    { name: 'Sync', description: 'Blockchain synchronization (admin only)' },
  ],
  components: {
    securitySchemes: {
      bearerAuth: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
        description: 'JWT token from /auth/login or /auth/register',
      },
      walletAuth: {
        type: 'apiKey',
        in: 'header',
        name: 'X-Wallet-Address',
        description: 'Stellar wallet address for wallet-based authentication',
      },
    },
    parameters: {
      Cursor: cursorPaginationParameters[0],
      Limit: cursorPaginationParameters[1],
      IdempotencyKey: idempotencyHeaderParameter,
    },
    schemas: {
      // Auth schemas
      RegisterRequest: {
        type: 'object',
        required: ['email', 'password'],
        properties: {
          email: { type: 'string', format: 'email' },
          password: { type: 'string', minLength: 8 },
          walletAddress: { type: 'string' },
        },
      },
      LoginRequest: {
        type: 'object',
        required: ['email', 'password'],
        properties: {
          email: { type: 'string', format: 'email' },
          password: { type: 'string' },
        },
      },
      AuthResponse: {
        type: 'object',
        properties: {
          token: { type: 'string' },
          user: { $ref: '#/components/schemas/User' },
        },
      },
      User: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          email: { type: 'string', format: 'email' },
          role: { type: 'string', enum: ['owner', 'tenant', 'admin'] },
          walletAddress: { type: 'string' },
          createdAt: { type: 'string', format: 'date-time' },
        },
      },

      // Property schemas
      Property: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          ownerId: { type: 'string', format: 'uuid' },
          title: { type: 'string' },
          description: { type: 'string' },
          pricePerNight: { type: 'number' },
          location: { type: 'string' },
          images: { type: 'array', items: { type: 'string' } },
          amenities: { type: 'array', items: { type: 'string' } },
          bedrooms: { type: 'integer' },
          bathrooms: { type: 'integer' },
          maxGuests: { type: 'integer' },
          status: { type: 'string', enum: ['active', 'inactive', 'pending'] },
          createdAt: { type: 'string', format: 'date-time' },
          updatedAt: { type: 'string', format: 'date-time' },
        },
      },
      CreatePropertyRequest: {
        type: 'object',
        required: ['title', 'description', 'pricePerNight', 'location'],
        properties: {
          title: { type: 'string', minLength: 3, maxLength: 200 },
          description: { type: 'string', minLength: 10 },
          pricePerNight: { type: 'number', minimum: 1 },
          location: { type: 'string', minLength: 2 },
          images: { type: 'array', items: { type: 'string' } },
          amenities: { type: 'array', items: { type: 'string' } },
          bedrooms: { type: 'integer', minimum: 0 },
          bathrooms: { type: 'integer', minimum: 0 },
          maxGuests: { type: 'integer', minimum: 1 },
        },
      },
      UpdatePropertyRequest: {
        type: 'object',
        properties: {
          title: { type: 'string', minLength: 3, maxLength: 200 },
          description: { type: 'string', minLength: 10 },
          pricePerNight: { type: 'number', minimum: 1 },
          location: { type: 'string', minLength: 2 },
          images: { type: 'array', items: { type: 'string' } },
          amenities: { type: 'array', items: { type: 'string' } },
          bedrooms: { type: 'integer', minimum: 0 },
          bathrooms: { type: 'integer', minimum: 0 },
          maxGuests: { type: 'integer', minimum: 1 },
          status: { type: 'string', enum: ['active', 'inactive', 'pending'] },
        },
      },
      PropertyListResponse: {
        type: 'object',
        properties: {
          properties: { type: 'array', items: { $ref: '#/components/schemas/Property' } },
          total: { type: 'integer' },
          page: { type: 'integer' },
          limit: { type: 'integer' },
          nextCursor: { type: 'string', nullable: true },
        },
      },

      // Booking schemas
      Booking: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          propertyId: { type: 'string', format: 'uuid' },
          tenantId: { type: 'string', format: 'uuid' },
          checkIn: { type: 'string', format: 'date' },
          checkOut: { type: 'string', format: 'date' },
          totalPrice: { type: 'number' },
          status: { type: 'string', enum: ['pending', 'confirmed', 'cancelled', 'completed'] },
          escrowTxHash: { type: 'string' },
          createdAt: { type: 'string', format: 'date-time' },
          updatedAt: { type: 'string', format: 'date-time' },
        },
      },
      CreateBookingRequest: {
        type: 'object',
        required: ['propertyId', 'checkIn', 'checkOut'],
        properties: {
          propertyId: { type: 'string', format: 'uuid' },
          checkIn: { type: 'string', format: 'date' },
          checkOut: { type: 'string', format: 'date' },
        },
      },
      UpdateBookingRequest: {
        type: 'object',
        properties: {
          status: { type: 'string', enum: ['confirmed', 'cancelled'] },
          escrowTxHash: { type: 'string' },
        },
      },

      // Error schemas
      Error: {
        type: 'object',
        required: ['error', 'message', 'statusCode'],
        properties: {
          error: { type: 'string' },
          message: { type: 'string' },
          statusCode: { type: 'integer' },
        },
      },
      ValidationError: {
        type: 'object',
        required: ['error', 'details'],
        properties: {
          error: { type: 'string', example: 'Validation Error' },
          message: { type: 'string' },
          statusCode: { type: 'integer' },
          details: { type: 'array', items: { type: 'object' } },
        },
      },

      // Location schemas
      Location: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          name: { type: 'string' },
          country: { type: 'string' },
          region: { type: 'string' },
          latitude: { type: 'number' },
          longitude: { type: 'number' },
        },
      },

      // Review schemas
      Review: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          propertyId: { type: 'string', format: 'uuid' },
          authorId: { type: 'string', format: 'uuid' },
          rating: { type: 'number', minimum: 1, maximum: 5 },
          comment: { type: 'string' },
          createdAt: { type: 'string', format: 'date-time' },
          updatedAt: { type: 'string', format: 'date-time' },
        },
      },
      CreateReviewRequest: {
        type: 'object',
        required: ['propertyId', 'rating', 'comment'],
        properties: {
          propertyId: { type: 'string', format: 'uuid' },
          rating: { type: 'number', minimum: 1, maximum: 5 },
          comment: { type: 'string', minLength: 10 },
        },
      },
      ReviewResponse: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          propertyId: { type: 'string', format: 'uuid' },
          authorId: { type: 'string', format: 'uuid' },
          rating: { type: 'number', minimum: 1, maximum: 5 },
          comment: { type: 'string' },
          hostResponse: { type: 'string' },
          createdAt: { type: 'string', format: 'date-time' },
          updatedAt: { type: 'string', format: 'date-time' },
        },
      },

      // Wishlist schemas
      Wishlist: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          userId: { type: 'string', format: 'uuid' },
          propertyId: { type: 'string', format: 'uuid' },
          createdAt: { type: 'string', format: 'date-time' },
        },
      },
      WishlistResponse: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          userId: { type: 'string', format: 'uuid' },
          properties: { type: 'array', items: { $ref: '#/components/schemas/Property' } },
          total: { type: 'integer' },
          nextCursor: { type: 'string', nullable: true },
        },
      },

      // Notification schemas
      Notification: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          userId: { type: 'string', format: 'uuid' },
          title: { type: 'string' },
          message: { type: 'string' },
          type: { type: 'string', enum: ['booking', 'review', 'system', 'message'] },
          read: { type: 'boolean' },
          createdAt: { type: 'string', format: 'date-time' },
        },
      },
      NotificationPreferences: {
        type: 'object',
        properties: {
          userId: { type: 'string', format: 'uuid' },
          emailNotifications: { type: 'boolean' },
          pushNotifications: { type: 'boolean' },
          smsNotifications: { type: 'boolean' },
          createdAt: { type: 'string', format: 'date-time' },
          updatedAt: { type: 'string', format: 'date-time' },
        },
      },

      // Calendar schemas
      CalendarAvailability: {
        type: 'object',
        properties: {
          propertyId: { type: 'string', format: 'uuid' },
          date: { type: 'string', format: 'date' },
          available: { type: 'boolean' },
          price: { type: 'number' },
        },
      },
      SeasonalRate: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          propertyId: { type: 'string', format: 'uuid' },
          seasonName: { type: 'string' },
          startDate: { type: 'string', format: 'date' },
          endDate: { type: 'string', format: 'date' },
          priceMultiplier: { type: 'number', minimum: 0.1, maximum: 10 },
          createdAt: { type: 'string', format: 'date-time' },
        },
      },
      CreateSeasonalRateRequest: {
        type: 'object',
        required: ['seasonName', 'startDate', 'endDate', 'priceMultiplier'],
        properties: {
          seasonName: { type: 'string' },
          startDate: { type: 'string', format: 'date' },
          endDate: { type: 'string', format: 'date' },
          priceMultiplier: { type: 'number', minimum: 0.1, maximum: 10 },
        },
      },
      CalendarEvent: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          propertyId: { type: 'string', format: 'uuid' },
          title: { type: 'string' },
          startDate: { type: 'string', format: 'date' },
          endDate: { type: 'string', format: 'date' },
          type: { type: 'string', enum: ['blocked', 'maintenance', 'booking'] },
          createdAt: { type: 'string', format: 'date-time' },
        },
      },
    },
    responses: {
      BadRequest: {
        description: 'Bad Request - Invalid input data',
        content: {
          'application/json': {
            schema: { $ref: '#/components/schemas/ValidationError' },
          },
        },
      },
      Unauthorized: {
        description: 'Unauthorized - Invalid or missing authentication',
        content: {
          'application/json': {
            schema: { $ref: '#/components/schemas/Error' },
          },
        },
      },
      Forbidden: {
        description: 'Forbidden - Insufficient permissions',
        content: {
          'application/json': {
            schema: { $ref: '#/components/schemas/Error' },
          },
        },
      },
      NotFound: {
        description: 'Not Found - Resource does not exist',
        content: {
          'application/json': {
            schema: { $ref: '#/components/schemas/Error' },
          },
        },
      },
      Conflict: {
        description: 'Conflict - Resource already exists',
        content: {
          'application/json': {
            schema: { $ref: '#/components/schemas/Error' },
          },
        },
      },
      InternalServerError: {
        description: 'Internal Server Error',
        content: {
          'application/json': {
            schema: { $ref: '#/components/schemas/Error' },
          },
        },
      },
    },
  },
  paths: {
    '/health': {
      get: {
        summary: 'Health check endpoint',
        description: 'Returns API health status',
        tags: ['Health'],
        responses: {
          '200': {
            description: 'API is healthy',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    status: { type: 'string', example: 'ok' },
                    timestamp: { type: 'string', format: 'date-time' },
                  },
                },
              },
            },
          },
        },
      },
    },
    // Auth endpoints
    '/auth/register': {
      post: {
        summary: 'Register a new user',
        description: 'Create a new user account with email/password and optional wallet address',
        tags: ['Authentication'],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/RegisterRequest' },
            },
          },
        },
        responses: {
          '201': {
            description: 'User registered successfully',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/AuthResponse' },
              },
            },
          },
          '400': { $ref: '#/components/responses/BadRequest' },
          '409': { $ref: '#/components/responses/Conflict' },
        },
      },
    },
    '/auth/login': {
      post: {
        summary: 'Login user',
        description: 'Authenticate with email and password to receive JWT token',
        tags: ['Authentication'],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/LoginRequest' },
            },
          },
        },
        responses: {
          '200': {
            description: 'Login successful',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/AuthResponse' },
              },
            },
          },
          '401': { $ref: '#/components/responses/Unauthorized' },
        },
      },
    },

    // Property endpoints
    '/api/properties': {
      get: {
        summary: 'List properties',
        description:
          'Get all available properties with optional filtering. Supports cursor ' +
          'pagination via `cursor` and `limit`; `page`/`limit` is also accepted.',
        tags: ['Properties'],
        parameters: [
          {
            name: 'location',
            in: 'query',
            description: 'Filter by location',
            schema: { type: 'string' },
          },
          {
            name: 'minPrice',
            in: 'query',
            description: 'Minimum price per night',
            schema: { type: 'number' },
          },
          {
            name: 'maxPrice',
            in: 'query',
            description: 'Maximum price per night',
            schema: { type: 'number' },
          },
          { $ref: '#/components/parameters/Cursor' },
          { $ref: '#/components/parameters/Limit' },
          {
            name: 'page',
            in: 'query',
            description: 'Page number for pagination (legacy; prefer `cursor`)',
            schema: { type: 'integer', default: 1 },
          },
        ],
        responses: {
          '200': {
            description: 'Properties list',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/PropertyListResponse' },
              },
            },
          },
          '400': { $ref: '#/components/responses/BadRequest' },
        },
      },
      post: {
        summary: 'Create property',
        description: 'Create a new property listing (owner only)',
        tags: ['Properties'],
        security: [{ bearerAuth: [] }],
        parameters: [{ $ref: '#/components/parameters/IdempotencyKey' }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/CreatePropertyRequest' },
            },
          },
        },
        responses: {
          '201': {
            description: 'Property created',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Property' },
              },
            },
          },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
        },
      },
    },
    '/api/properties/{id}': {
      get: {
        summary: 'Get property',
        description: 'Get a single property by ID',
        tags: ['Properties'],
        parameters: [
          {
            name: 'id',
            in: 'path',
            required: true,
            description: 'Property UUID',
            schema: { type: 'string', format: 'uuid' },
          },
        ],
        responses: {
          '200': {
            description: 'Property details',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Property' },
              },
            },
          },
          '404': { $ref: '#/components/responses/NotFound' },
        },
      },
      put: {
        summary: 'Update property',
        description: 'Update a property (owner only)',
        tags: ['Properties'],
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: 'id',
            in: 'path',
            required: true,
            description: 'Property UUID',
            schema: { type: 'string', format: 'uuid' },
          },
          { $ref: '#/components/parameters/IdempotencyKey' },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/UpdatePropertyRequest' },
            },
          },
        },
        responses: {
          '200': {
            description: 'Property updated',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Property' },
              },
            },
          },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
          '404': { $ref: '#/components/responses/NotFound' },
        },
      },
      delete: {
        summary: 'Delete property',
        description: 'Delete a property (owner only)',
        tags: ['Properties'],
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: 'id',
            in: 'path',
            required: true,
            description: 'Property UUID',
            schema: { type: 'string', format: 'uuid' },
          },
        ],
        responses: {
          '204': { description: 'Property deleted' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
          '404': { $ref: '#/components/responses/NotFound' },
        },
      },
    },

    // Booking endpoints
    '/api/bookings': {
      get: {
        summary: 'List bookings',
        description: 'Get bookings for the authenticated user',
        tags: ['Bookings'],
        security: [{ bearerAuth: [] }],
        parameters: [
          { $ref: '#/components/parameters/Cursor' },
          { $ref: '#/components/parameters/Limit' },
        ],
        responses: {
          '200': {
            description: 'Bookings list',
            content: {
              'application/json': {
                schema: {
                  type: 'array',
                  items: { $ref: '#/components/schemas/Booking' },
                },
              },
            },
          },
          '401': { $ref: '#/components/responses/Unauthorized' },
        },
      },
      post: {
        summary: 'Create booking',
        description: 'Create a new booking for a property',
        tags: ['Bookings'],
        security: [{ bearerAuth: [] }],
        parameters: [{ $ref: '#/components/parameters/IdempotencyKey' }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/CreateBookingRequest' },
            },
          },
        },
        responses: {
          '201': {
            description: 'Booking created',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Booking' },
              },
            },
          },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '409': { $ref: '#/components/responses/Conflict' },
        },
      },
    },
    '/api/bookings/{id}': {
      get: {
        summary: 'Get booking',
        description: 'Get a single booking by ID',
        tags: ['Bookings'],
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: 'id',
            in: 'path',
            required: true,
            description: 'Booking UUID',
            schema: { type: 'string', format: 'uuid' },
          },
        ],
        responses: {
          '200': {
            description: 'Booking details',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Booking' },
              },
            },
          },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '404': { $ref: '#/components/responses/NotFound' },
        },
      },
      patch: {
        summary: 'Update booking',
        description: 'Update booking status or escrow transaction',
        tags: ['Bookings'],
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: 'id',
            in: 'path',
            required: true,
            description: 'Booking UUID',
            schema: { type: 'string', format: 'uuid' },
          },
          { $ref: '#/components/parameters/IdempotencyKey' },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/UpdateBookingRequest' },
            },
          },
        },
        responses: {
          '200': {
            description: 'Booking updated',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Booking' },
              },
            },
          },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '404': { $ref: '#/components/responses/NotFound' },
        },
      },
      delete: {
        summary: 'Delete booking',
        description: 'Permanently delete a booking record',
        tags: ['Bookings'],
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: 'id',
            in: 'path',
            required: true,
            description: 'Booking UUID',
            schema: { type: 'string', format: 'uuid' },
          },
        ],
        responses: {
          '204': { description: 'Booking deleted' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '404': { $ref: '#/components/responses/NotFound' },
        },
      },
    },

    '/api/bookings/{id}/cancel': {
      post: {
        summary: 'Cancel booking',
        description:
          'Cancel a booking as the tenant. The refund amount is computed from the ' +
          'configured refund policy (full / partial / none), the escrow is settled ' +
          'accordingly, and both the tenant and host are notified. Only the tenant ' +
          'may cancel, and only bookings in a cancellable state (Pending/Confirmed) ' +
          'are eligible.',
        tags: ['Bookings'],
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: 'id',
            in: 'path',
            required: true,
            description: 'Booking UUID',
            schema: { type: 'string', format: 'uuid' },
          },
          { $ref: '#/components/parameters/IdempotencyKey' },
        ],
        requestBody: {
          required: false,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  reason: { type: 'string', maxLength: 2000, description: 'Optional cancellation reason' },
                },
              },
            },
          },
        },
        responses: {
          '200': {
            description: 'Booking cancelled with refund details',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Booking' },
              },
            },
          },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
          '404': { $ref: '#/components/responses/NotFound' },
          '409': { description: 'Booking is not in a cancellable state' },
        },
      },
    },

    // Location endpoints
    '/api/locations': {
      get: {
        summary: 'List locations',
        description: 'Get all available locations for property search',
        tags: ['Locations'],
        responses: {
          '200': {
            description: 'Locations list',
            content: {
              'application/json': {
                schema: {
                  type: 'array',
                  items: { $ref: '#/components/schemas/Location' },
                },
              },
            },
          },
        },
      },
    },

    // Review endpoints
    '/api/reviews': {
      post: {
        summary: 'Create review',
        description: 'Submit a review for a property',
        tags: ['Reviews'],
        security: [{ bearerAuth: [] }],
        parameters: [{ $ref: '#/components/parameters/IdempotencyKey' }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/CreateReviewRequest' },
            },
          },
        },
        responses: {
          '201': {
            description: 'Review created',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Review' },
              },
            },
          },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
        },
      },
    },
    '/api/reviews/property/{id}': {
      get: {
        summary: 'Get property reviews',
        description: 'Get all reviews for a specific property',
        tags: ['Reviews'],
        parameters: [
          {
            name: 'id',
            in: 'path',
            required: true,
            description: 'Property UUID',
            schema: { type: 'string', format: 'uuid' },
          },
          { $ref: '#/components/parameters/Cursor' },
          { $ref: '#/components/parameters/Limit' },
        ],
        responses: {
          '200': {
            description: 'Property reviews',
            content: {
              'application/json': {
                schema: {
                  type: 'array',
                  items: { $ref: '#/components/schemas/ReviewResponse' },
                },
              },
            },
          },
          '404': { $ref: '#/components/responses/NotFound' },
        },
      },
    },
    '/api/reviews/user/{id}': {
      get: {
        summary: 'Get user reviews',
        description: 'Get all reviews by a specific user',
        tags: ['Reviews'],
        parameters: [
          {
            name: 'id',
            in: 'path',
            required: true,
            description: 'User UUID',
            schema: { type: 'string', format: 'uuid' },
          },
          { $ref: '#/components/parameters/Cursor' },
          { $ref: '#/components/parameters/Limit' },
        ],
        responses: {
          '200': {
            description: 'User reviews',
            content: {
              'application/json': {
                schema: {
                  type: 'array',
                  items: { $ref: '#/components/schemas/ReviewResponse' },
                },
              },
            },
          },
        },
      },
    },
    '/api/reviews/user/{id}/average': {
      get: {
        summary: 'Get user average rating',
        description: 'Get average rating for a specific user',
        tags: ['Reviews'],
        parameters: [
          {
            name: 'id',
            in: 'path',
            required: true,
            description: 'User UUID',
            schema: { type: 'string', format: 'uuid' },
          },
        ],
        responses: {
          '200': {
            description: 'Average rating',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    userId: { type: 'string', format: 'uuid' },
                    averageRating: { type: 'number', minimum: 1, maximum