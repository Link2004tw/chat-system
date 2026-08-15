# Files 
```
chat-app-backend/
├── src/
│   ├── config/                  # Configuration & environment
│   │   ├── env.ts               # Load and validate env vars (e.g., with zod or @fastify/env)
│   │   └── cloudinary.ts        # Cloudinary config/setup
│   │
│   ├── plugins/                 # Fastify plugins registration
│   │   ├── clerk.ts             # Clerk auth plugin
│   │   ├── mongodb.ts           # MongoDB connection
│   │   ├── websocket.ts         # @fastify/websocket
│   │   └── cors-helmet.ts       # Security plugins
│   │
│   ├── routes/                  # All API routes
│   │   ├── auth/                # Auth-related (me, webhook if needed)
│   │   │   └── me.route.ts
│   │   ├── chats/               # Chat management
│   │   │   ├── chats.route.ts   # GET/POST /chats
│   │   │   └── chatId.route.ts  # /chats/:id
│   │   ├── messages/            # Message routes (REST fallback)
│   │   │   └── messages.route.ts
│   │   └── index.ts             # Barrel file to register all routes
│   │
│   ├── websocket/               # Real-time logic (core of chat)
│   │   ├── handlers/            # Message handlers
│   │   │   ├── message.handler.ts
│   │   │   ├── typing.handler.ts
│   │   │   └── join-leave.handler.ts
│   │   └── socket.route.ts      # The /ws route + connection logic
│   │
│   ├── services/                # Business logic (reusable across routes/WS)
│   │   ├── user.service.ts      # Upsert user from Clerk, get profile
│   │   ├── chat.service.ts      # Create/find chats
│   │   └── message.service.ts   # Save message, broadcast
│   │
│   ├── schemas/                 # MongoDB schemas (Mongoose or type definitions)
│   │   ├── user.schema.ts
│   │   ├── chat.schema.ts
│   │   └── message.schema.ts
│   │
│   ├── types/                   # Global TypeScript types
│   │   ├── clerk.d.ts           # Extend Fastify request with Clerk user
│   │   └── index.d.ts
│   │
│   ├── utils/                   # Helper functions
│   │   └── error.handler.ts
│   │
│   └── server.ts                # Main entry point – register plugins & routes
│
├── .env                         # Environment variables
├── .env.example
├── .gitignore
├── tsconfig.json
├── package.json
└── README.md
```