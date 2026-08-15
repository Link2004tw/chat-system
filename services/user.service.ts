// src/services/user.service.ts
import type { FastifyInstance } from 'fastify';
import { User } from '../schema/user.schema.js';
import { clerkClient } from '@clerk/fastify';

export async function getOrCreateUser(fastify: FastifyInstance, clerkUser: any) {
    //console.log("clerkUser:", clerkUser.sessionClaims);

    const { userid: userId, email, username, image } = clerkUser.sessionClaims;
    let user = await User.findOne({ userId });

    if (!user) {
        console.log("User not found");
        // Generate a unique username if Clerk doesn't provide one or it's taken
        let baseUsername = username || email.split('@')[0];
        let finalUsername = baseUsername;
        let counter = 1;
        console.log("baseUsername:", baseUsername);
        console.log("finalUsername:", finalUsername);
        console.log("counter:", counter);

        while (await User.findOne({ username: finalUsername })) {
            finalUsername = `${baseUsername}${counter}`;
            counter++;
        }

        user = new User({
            userId,
            email: email,
            username: finalUsername,
            profileImageUrl: image || '', // Use Clerk's default avatar
        });

        await user.save();
        fastify.log.info(`Created new local user: @${user.username}`);
    }

    return user;
}

// Optional: Update username or avatar later
export async function updateUserProfile(clerkId: string, updates: { username?: string; profileImageUrl?: string }) {
    const user = await User.findOne({ clerkId });
    if (!user) throw new Error('User not found');

    if (updates.username && updates.username !== user.username) {
        const existing = await User.findOne({ username: updates.username });
        if (existing) throw new Error('Username already taken');
        user.username = updates.username;
    }

    if (updates.profileImageUrl) {
        user.profileImageUrl = updates.profileImageUrl;
    }

    await user.save();
    return user;
}


export async function getOrCreateUserById(clerkUserId: string) {
    let user = await User.findOne({ userId: clerkUserId });

    if (!user) {
        // Fetch latest data from Clerk
        const clerkUser = await clerkClient.users.getUser(clerkUserId);

        const primaryEmail = clerkUser.emailAddresses.find(
            (e: any) => e.id === clerkUser.primaryEmailAddressId
        )?.emailAddress;

        // Generate a unique username if needed (Clerk may not have one)
        let baseUsername = clerkUser.username || clerkUser.firstName || 'user';
        let username = baseUsername.toLowerCase().replace(/\s+/g, '_');
        let uniqueUsername = username;
        let counter = 1;

        // Ensure uniqueness
        while (await User.findOne({ username: uniqueUsername })) {
            uniqueUsername = `${username}${counter}`;
            counter++;
        }

        user = new User({
            userId: clerkUserId,
            email: primaryEmail,
            username: uniqueUsername,
            profileImageUrl: clerkUser.imageUrl || '', // Use Clerk's default avatar
        });

        await user.save();
    }

    return user;
}