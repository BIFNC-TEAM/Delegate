import { createRequire } from 'node:module';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const sharp = createRequire(import.meta.url)('sharp');
const mocks = vi.hoisted(() => ({ send: vi.fn(), config: vi.fn() }));
vi.mock('@aws-sdk/client-s3', async (original) => ({ ...await original<typeof import('@aws-sdk/client-s3')>(), S3Client: class { send = mocks.send; destroy() {} } }));
vi.mock('../src/knowledge-storage', () => ({ getKnowledgeObjectStoreConfig: mocks.config }));
import { localAccountPortrait, avatarObjectKey, managedAvatarObjectKey, normalizeOwnerAvatar, storeOwnerAvatar, readOwnerAvatarObject, MAX_AVATAR_FILE_BYTES } from '../src/owner-avatar-storage';
beforeEach(() => {
  vi.clearAllMocks(); vi.stubEnv('NEXT_PUBLIC_DASHBOARD_URL', 'https://dashboard.example.com');
  mocks.config.mockReturnValue({ endpoint:'https://cos.ap-guangzhou.myqcloud.com', bucket:'test-bucket', region:'ap-guangzhou', forcePathStyle:false, accessKeyId:'test-key', secretAccessKey:'test-secret' });
  mocks.send.mockResolvedValue({});
});
afterEach(() => vi.unstubAllEnvs());
const png = () => sharp({create:{width:640,height:320,channels:4,background:{r:10,g:160,b:145,alpha:0.5}}}).png().toBuffer();
describe('COS avatar storage', () => {
  it('decodes, center-crops and re-encodes as a 512px JPEG without embedded metadata', async () => {
    const original=await sharp(await png()).withMetadata({orientation:6}).jpeg().toBuffer();
    expect((await sharp(original).metadata()).exif).toBeDefined();
    const result=await normalizeOwnerAvatar(original); const meta=await sharp(result).metadata();
    expect(meta).toMatchObject({format:'jpeg',width:512,height:512,hasAlpha:false}); expect(meta.exif).toBeUndefined();
  });
  it.each([new Uint8Array(), new Uint8Array(MAX_AVATAR_FILE_BYTES+1)])('rejects empty or oversized input before storage',async(bytes)=>{await expect(normalizeOwnerAvatar(bytes)).rejects.toMatchObject({status:413});expect(mocks.send).not.toHaveBeenCalled();});
  it('rejects SVG, corrupt data and excessive pixel dimensions',async()=>{
    await expect(normalizeOwnerAvatar(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"></svg>'))).rejects.toMatchObject({status:415});
    await expect(normalizeOwnerAvatar(Buffer.from('not an image'))).rejects.toMatchObject({status:415});
    await expect(normalizeOwnerAvatar(Buffer.from([137,80,78,71,13,10,26,10]))).rejects.toMatchObject({status:400});
    const huge=await sharp({create:{width:5000,height:5000,channels:3,background:'#fff'}}).png().toBuffer();
    await expect(normalizeOwnerAvatar(huge)).rejects.toMatchObject({status:400});
  });
  it('writes a private COS object under the owner namespace and returns a stable display URL',async()=>{
    const stored=await storeOwnerAvatar('owner-one',await png());
    expect(stored.key).toMatch(/^avatars\/[a-f0-9]{32}\/[a-f0-9-]{36}\.jpg$/);
    expect(stored.url).toMatch(/^https:\/\/dashboard.example.com\/api\/avatars\//);
    expect(mocks.send.mock.calls[0]![0].input).toMatchObject({Bucket:'test-bucket',Key:stored.key,ContentType:'image/jpeg',ACL:'private'});
    expect(managedAvatarObjectKey(stored.url,'owner-one')).toBe(stored.key);
    expect(managedAvatarObjectKey(stored.url,'another-owner')).toBeNull();
    expect(managedAvatarObjectKey(stored.url.replace('dashboard.example.com','evil.test'),'owner-one')).toBeNull();
  });
  it("C018 checks a representative upload after normalization but before writing the object", async () => {
    const denied = new Error("Permission revoked");
    const beforeWrite = vi.fn().mockRejectedValue(denied);
    await expect(storeOwnerAvatar("owner", Buffer.from("not an image"), beforeWrite))
      .rejects.toMatchObject({ status: 415 });
    expect(beforeWrite).not.toHaveBeenCalled();
    await expect(storeOwnerAvatar("owner", await png(), beforeWrite)).rejects.toBe(denied);
    expect(beforeWrite).toHaveBeenCalledOnce();
    expect(mocks.send).not.toHaveBeenCalled();
  });
  it("C018 accepts only the exact issued dashboard URL for the specified owner", async () => {
    const { url, key } = await storeOwnerAvatar("owner", await png());
    expect(managedAvatarObjectKey(url, "owner")).toBe(key);
    expect(managedAvatarObjectKey(url)).toBe(key);
    expect.soft(managedAvatarObjectKey(url, "")).toBeNull();
    for (const variant of [
      url.replace("://", "://user:password@"), url.replace("://", "://@"),
      url.replace("/api/", "/elsewhere/../api/"), url.replace("/api/", "/%2e/api/"),
      url.replace("/api/", "\\api/"), url.replace("/api/", ":443/api/"),
      url + "?", url + "#", url + "?query", url + "#fragment", url + " ",
    ]) expect.soft(managedAvatarObjectKey(variant, "owner"), variant).toBeNull();
    expect(mocks.send).toHaveBeenCalledOnce();
  });
  it('fails closed if storage is not configured for Tencent COS',async()=>{
    mocks.config.mockReturnValue({endpoint:'http://localhost:9000',bucket:'local',region:'x'});
    await expect(storeOwnerAvatar('owner',await png())).rejects.toMatchObject({status:503});expect(mocks.send).not.toHaveBeenCalled();
  });
  it('rejects traversal and restricts reads to bounded JPEG objects',async()=>{
    expect(()=>avatarObjectKey('../knowledge','anything')).toThrow();
    const owner='a'.repeat(32),id='12345678-1234-4234-8234-123456789abc';
    mocks.send.mockResolvedValue({Body:Readable.from([Buffer.from([255,216,255,217])]),ContentType:'image/jpeg',ContentLength:4});
    await expect(readOwnerAvatarObject(owner,id)).resolves.toEqual(Buffer.from([255,216,255,217]));
    mocks.send.mockResolvedValue({Body:Readable.from(['<script>']),ContentType:'text/html'});
    await expect(readOwnerAvatarObject(owner,id)).rejects.toMatchObject({status:502});
    mocks.send.mockRejectedValue({name:'NoSuchKey'});await expect(readOwnerAvatarObject(owner,id)).rejects.toMatchObject({status:404});
  });
});

describe("development workbench portrait",()=>{
  beforeEach(()=>{
    vi.stubEnv("NODE_ENV","development");
    vi.stubEnv("NEXT_PUBLIC_DASHBOARD_URL","http://localhost:3001");
    vi.stubEnv("DATABASE_URL","postgresql://localhost/delegate_post_test");
    mocks.config.mockReturnValue({...mocks.config(),endpoint:"http://127.0.0.1:19000"});
  });
  it("does not select local storage in production, on external hosts or outside a development database",async()=>{
    vi.stubEnv("NODE_ENV","production");
    expect(await localAccountPortrait("owner","get")).toBeNull();
    vi.stubEnv("NODE_ENV","development");
    vi.stubEnv("NEXT_PUBLIC_DASHBOARD_URL","https://app.example.com");
    expect(await localAccountPortrait("owner","get")).toBeNull();
    vi.stubEnv("NEXT_PUBLIC_DASHBOARD_URL","http://localhost:3001");
    vi.stubEnv("DATABASE_URL","postgresql://localhost/other");
    expect(await localAccountPortrait("owner","get")).toBeNull();
    expect(mocks.send).not.toHaveBeenCalled();
  });
  it("uses the loopback store for representative avatars only in local development", async () => {
    const file = await png();
    const {url} = await storeOwnerAvatar("owner", file);
    expect(managedAvatarObjectKey(url, "owner")).toBeTruthy();
    expect(managedAvatarObjectKey(url, "another")).toBeNull();
    vi.stubEnv("NODE_ENV", "production");
    await expect(storeOwnerAvatar("owner", file)).rejects.toMatchObject({status:503});
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("DATABASE_URL", "postgresql://localhost/other");
    await expect(storeOwnerAvatar("owner", file)).rejects.toMatchObject({status:503});
    expect(mocks.send).toHaveBeenCalledTimes(1);
  });
  it("stores a normalized private image with a distinct owner path",async()=>{
    const one=await localAccountPortrait("one","avatar-upload",await png());
    await localAccountPortrait("two","avatar-upload",await png());
    expect(one?.avatar).toMatch(/^data:image\/jpeg/);
    const [a,b]=mocks.send.mock.calls.map(([cmd])=>cmd.input);
    expect(a.Key).not.toBe(b.Key);
    expect(a.Key).toMatch(/^local-account-portraits\//);
    expect(a.ACL).toBe("private");
  });
});
