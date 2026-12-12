export interface KeyResponse {
  success: boolean;
  apiKey: string;
}

export interface RotateKeyResponse {
  success: boolean;
  apiKey: string;
  rotatedAt: string;
  rotationCount: number;
  message: string;
}
