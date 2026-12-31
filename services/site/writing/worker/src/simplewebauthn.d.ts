// The parts of `@simplewebauthn/server` 14.0.3 that auth.ts uses, as the package's own types say them (#2877). The
// package belongs to this spike (writing/package.json) and is not among the installed ones the type check can read.
declare module "@simplewebauthn/server" {
  /** What `navigator.credentials.create` is given, as JSON. The page passes it on whole. */
  export interface PublicKeyCredentialCreationOptionsJSON {
    rp: { id?: string; name: string };
    user: { id: string; name: string; displayName: string };
    challenge: string;
    pubKeyCredParams: { alg: number; type: "public-key" }[];
    timeout?: number;
  }
  /** What `navigator.credentials.get` is given, as JSON. */
  export interface PublicKeyCredentialRequestOptionsJSON {
    challenge: string;
    timeout?: number;
    rpId?: string;
    userVerification?: "required" | "preferred" | "discouraged";
  }
  /** A new passkey as the browser answers with it. Binary fields are base64url. */
  export interface RegistrationResponseJSON {
    id: string;
    rawId: string;
    response: { clientDataJSON: string; attestationObject: string; transports?: string[] };
    clientExtensionResults: object;
    type: "public-key";
  }
  /** A sign-in as the browser answers with it. Binary fields are base64url. */
  export interface AuthenticationResponseJSON {
    id: string;
    rawId: string;
    response: { clientDataJSON: string; authenticatorData: string; signature: string; userHandle?: string };
    clientExtensionResults: object;
    type: "public-key";
  }
  export interface WebAuthnCredential {
    id: string;
    publicKey: Uint8Array<ArrayBuffer>;
    /** How often the authenticator says it has signed. */
    counter: number;
    transports?: string[];
  }

  export function generateRegistrationOptions(options: {
    rpName: string;
    rpID: string;
    userName: string;
    userID?: Uint8Array<ArrayBuffer>;
    attestationType?: "direct" | "enterprise" | "none";
    authenticatorSelection?: { residentKey?: "required" | "preferred" | "discouraged"; userVerification?: "required" | "preferred" | "discouraged" };
  }): Promise<PublicKeyCredentialCreationOptionsJSON>;
  export function verifyRegistrationResponse(options: {
    response: RegistrationResponseJSON;
    expectedChallenge: string;
    expectedOrigin: string;
    expectedRPID?: string;
    requireUserVerification?: boolean;
  }): Promise<{ verified: false; registrationInfo?: never } | { verified: true; registrationInfo: { credential: WebAuthnCredential } }>;
  export function generateAuthenticationOptions(options: { rpID: string; userVerification?: "required" | "preferred" | "discouraged" }): Promise<PublicKeyCredentialRequestOptionsJSON>;
  export function verifyAuthenticationResponse(options: {
    response: AuthenticationResponseJSON;
    expectedChallenge: string;
    expectedOrigin: string;
    expectedRPID: string;
    credential: WebAuthnCredential;
    requireUserVerification?: boolean;
  }): Promise<{ verified: boolean; authenticationInfo: { newCounter: number } }>;
}
