# Image CDN Infrastructure

Reusable CloudFront + Lambda@Edge image optimization CDN deployed via AWS CDK.

This is built for use in Triply on both mobile and web applications.

## Why We Built This

### The Problem

Car images were being served at full resolution regardless of display size:

| What was happening | Impact |
|-------------------|--------|
| Original image: 1600x2048 (2MB) | Slow page loads |
| Displayed at: 640x640 on mobile | ~8.9MB wasted per page |
| No caching at edge | High S3 bandwidth costs |
| No format optimization | JPEG instead of WebP |

### Before

```
Browser → S3 (full 2MB image) → Browser downscales to 640px
```
- Slow: 2-3 seconds to load images
- Expensive: ~$9/month S3 bandwidth
- Poor UX: Browser downscaling can look blurry

### After

```
Browser → CloudFront (cached 150KB WebP) → Crisp 640px image
```
- Fast: ~200ms first load, ~20ms cached
- Cheap: ~$2.70/month (usage-based)
- Sharp: Properly resized, optimized format

## How It Works

```
┌─────────────┐      ┌─────────────┐      ┌─────────────┐      ┌─────────┐
│   Browser   │ ──▶  │  CloudFront │ ──▶  │ Lambda@Edge │ ──▶  │   S3    │
│   (User)    │      │   (Cache)   │      │  (Resize)   │      │ (Store) │
└─────────────┘      └─────────────┘      └─────────────┘      └─────────┘
```

**Step by step:**

1. **User requests image**
   ```
   /car-photo.jpg?w=640&f=webp
   ```
   "Give me this image at 640px wide as WebP"

2. **CloudFront checks cache**
   - If cached → return immediately (fast!)
   - If not cached → ask Lambda@Edge

3. **Lambda@Edge processes**
   - Fetches original from S3
   - Resizes to 640px
   - Converts to WebP
   - Returns optimized image

4. **CloudFront caches result**
   - Stores for 1 year
   - Next request = instant response

**Result:**
- First request: ~200ms (resize happens)
- Subsequent requests: ~20ms (from cache)
- Image size: ~70% smaller

## Setup

```bash
# Install dependencies
npm install
cd lambda/image-resize && npm install && cd ../..

# Bootstrap CDK (first time only)
npx cdk bootstrap

# Deploy
npx cdk deploy \
  -c imageBucketName={imageBucketName} \
  -c imageBucketRegion=your-bucket-region

# Example for a bucket in eu-west-2 (London):
npx cdk deploy \
  -c imageBucketName={imageBucketName} \
  -c imageBucketRegion=eu-west-2
```

**Note:** The `imageBucketRegion` parameter is required and must match the region where your S3 bucket is located. This is necessary because the CloudFront stack is deployed to `us-east-1` (required for Lambda@Edge), but your bucket may be in a different region.

## Usage in Your App

1. Add the CloudFront domain to your `.env`:
   ```
   CLOUDFRONT_DOMAIN=d1234567890abc.cloudfront.net
   ```

2. Use the utility function:
   ```typescript
   import { getOptimizedImageUrl } from '~/utils/image-optimization';

   <img src={getOptimizedImageUrl(imageUrl, { width: 640 })} />
   ```

## Query Parameters

| Param | Description | Values |
|-------|-------------|--------|
| `w` | Width | 320, 480, 640, 800, 1024, 1200, 1600 |
| `q` | Quality | 60-90 (default: 80) |
| `f` | Format | webp, jpeg, png (default: auto) |

## Image Quality

The original high-resolution images are never modified. We serve the right size for each context:

| Context | Size | Why |
|---------|------|-----|
| Thumbnail | 480px | Small preview |
| Mobile | 640px | Phone screen |
| Desktop | 1024-1200px | Large display |
| Detail view | 1600px | Full quality |

Quality 80 is visually indistinguishable from 100 for most users, but ~70% smaller file size.

## Commands

```bash
npm run deploy   # Deploy stack
npm run destroy  # Remove stack
npm run diff     # Preview changes
npm run synth    # Generate CloudFormation template
```

## Development

### Lambda Function Build Process

The Lambda@Edge function is written in TypeScript and compiled to JavaScript before deployment.

**Directory Structure:**
```
lambda/image-resize/
├── index.ts          # TypeScript source code
├── package.json      # Dependencies
├── tsconfig.json     # TypeScript config
└── dist/             # Build output (gitignored)
    ├── index.js      # Compiled JavaScript (deployed)
    ├── node_modules/ # Production dependencies
    └── package.json  # Copied from root
```

**Build Steps:**
1. `pnpm run clean` - Removes previous build
2. `pnpm run compile` - Compiles TypeScript → JavaScript
3. `pnpm run copy-deps` - Copies package.json to dist/
4. `pnpm run install-deps` - Installs production dependencies in dist/

**What Gets Deployed:**
- ✅ `dist/index.js` - Compiled JavaScript
- ✅ `dist/node_modules/` - Production dependencies only
- ✅ `dist/package.json` - Package metadata
- ❌ `index.ts` - TypeScript source (excluded)
- ❌ Dev dependencies - Not needed in Lambda

The CDK stack references `lambda/image-resize/dist/` ensuring only compiled code is deployed.

## Security

| Measure | Implementation |
|---------|---------------|
| S3 not public | Origin Access Control (OAC) |
| Input validation | Only allowed widths, clamped quality |
| HTTPS only | Viewer protocol redirect |
| Graceful fallback | Returns original on error |

## Important: S3 Bucket Policy Setup

**⚠️ After deploying, you must manually add the bucket policy** to allow CloudFront to access your S3 bucket.

The deployment outputs a JSON policy statement that needs to be added to your S3 bucket's bucket policy. This is required because CDK cannot automatically update policies on imported (existing) buckets.

**Quick Setup:**
```bash
# Run the helper script (updates the bucket policy automatically)
./add-bucket-policy.sh
```

**Manual Setup:**
1. Go to AWS S3 Console → Your bucket → Permissions → Bucket Policy
2. Copy the policy statement from the CDK deployment outputs (`ImageCdn.BucketPolicyStatement`)
3. Add it to your bucket policy's `Statement` array
4. Save the policy

**Why this is needed:**
- CloudFront uses Origin Access Control (OAC) to securely access your S3 bucket
- The bucket policy must explicitly allow CloudFront service to read objects
- Without this policy, you'll get 503 errors when accessing images via CloudFront