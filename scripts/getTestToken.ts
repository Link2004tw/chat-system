import 'dotenv/config';
import { clerkClient } from '@clerk/fastify';

// Initialize the client
const client = clerkClient;

async function getTestToken() {
    try {
        // Get a test user
        const users = await client.users.getUserList({ limit: 1 });
        const testUser = users.data[0];
        //console.log(testUser);

        if (!testUser) {
            console.error('❌ No users found. Create a user in Clerk Dashboard first.');
            process.exit(1);
            return;
        }

        // Get active sessions for this user
        const sessions = await client.sessions.getSessionList({
            userId: testUser.id,
            status: 'active'
        });
        console.log(sessions);
        let token: any;

        if (sessions.data.length > 0) {
            // Use existing session
            const sessionId = sessions.data[0]!.id;
            token = await client.sessions.getToken(sessionId, 'test_auth');
        } else {
            // No active session - need to create one
            console.log('⚠️  No active session found for this user.');
            console.log('You have two options:\n');
            console.log('1. Sign in as this user via Clerk Dashboard or your frontend');
            console.log('2. Use a different approach to generate a token\n');

            // Alternative: Create a sign-in token (for testing)
            const signInToken = await client.signInTokens.createSignInToken({
                userId: testUser.id,
                expiresInSeconds: 300
            });

            console.log('🔗 Sign-in URL (use this to create a session):');
            console.log(signInToken.url);
            console.log('\nAfter signing in, run this script again.');
            process.exit(0);
        }

        console.log('✅ Test Token Generated!\n');
        console.log('User ID:', testUser.id);
        console.log('Email:', testUser.emailAddresses[0]?.emailAddress);
        console.log('\n📋 Token:');
        console.log(token);
        console.log('\n🧪 Test with cURL:');
        console.log(`curl -X GET http://localhost:3001/auth/me \\
  -H "Authorization: Bearer ${token}"`);

    } catch (error) {
        console.error('Error:', error);
    }
}

getTestToken();