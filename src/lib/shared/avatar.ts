/**
 * Account avatars are images uploaded to Cineplague and served from
 * /api/user/avatar/<userId>. Any other value in `user.image` (an absolute URL
 * from an older sign-in or set through the auth API) is never rendered: the
 * browser of whoever opens the user list would fetch it, telling that host
 * their IP address. Media-server avatars go through their own proxy routes.
 */
const UPLOADED_AVATAR_PATH = /^\/api\/user\/avatar\/[A-Za-z0-9_-]+$/;

export function isUploadedAvatarPath(image: unknown): image is string {
	return typeof image === 'string' && UPLOADED_AVATAR_PATH.test(image);
}

/** The avatar to render, or null when `image` is not an uploaded avatar. */
export function uploadedAvatarPath(image: string | null | undefined): string | null {
	return isUploadedAvatarPath(image) ? image : null;
}
