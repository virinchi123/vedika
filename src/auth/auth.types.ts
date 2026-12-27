export type Role = "ADMIN" | "MANAGER" | "VENDOR" | "VIEWER";

export type PublicUser = {
  id: string;
  name: string | null;
  emailAddress: string | null;
  phoneNumber: string | null;
  roles: Role[];
  createdAt: Date;
  updatedAt: Date;
};

export type AuthenticatedRequestUser = PublicUser & {
  sessionId: string;
};

declare global {
  namespace Express {
    interface Request {
      user?: AuthenticatedRequestUser;
    }
  }
}

export {};
