import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import type {
	CloudFrontRequest,
	CloudFrontRequestEvent,
	CloudFrontRequestResult,
} from "aws-lambda";
import sharp from "sharp";

// Security: Allowed dimensions to prevent abuse
const ALLOWED_WIDTHS = [
	320, 400, 440, 480, 640, 800, 1024, 1200, 1600,
] as const;
const MAX_DIMENSION = 1600;
const MIN_QUALITY = 60;
const MAX_QUALITY = 90;
const DEFAULT_QUALITY = 80;

// Supported output formats
const ALLOWED_FORMATS = ["webp", "jpeg", "jpg", "png"] as const;
type OutputFormat = "webp" | "jpeg" | "png";

function getNearestWidth(requested: number | null): number | null {
	if (!requested || requested <= 0) {
		return null;
	}

	if (requested > MAX_DIMENSION) {
		return MAX_DIMENSION;
	}

	return (
		ALLOWED_WIDTHS.find((w) => w >= requested) ||
		ALLOWED_WIDTHS[ALLOWED_WIDTHS.length - 1]
	);
}

function clampQuality(q: string | null): number {
	const quality = Number.parseInt(q || "", 10);

	if (Number.isNaN(quality)) {
		return DEFAULT_QUALITY;
	}

	return Math.min(Math.max(quality, MIN_QUALITY), MAX_QUALITY);
}

function getOutputFormat(
	requestedFormat: string | null,
	acceptHeader: string,
	originalUri: string,
): OutputFormat {
	// If format explicitly requested and valid, use it
	if (
		requestedFormat &&
		ALLOWED_FORMATS.includes(
			requestedFormat as (typeof ALLOWED_FORMATS)[number],
		)
	) {
		return requestedFormat === "jpg"
			? "jpeg"
			: (requestedFormat as OutputFormat);
	}

	// Auto-detect best format from Accept header
	if (!requestedFormat || requestedFormat === "auto") {
		if (acceptHeader?.includes("image/webp")) {
			return "webp";
		}
	}

	// Preserve PNG for transparency
	const pngMatch = /\.png$/i.exec(originalUri);
	if (pngMatch && !requestedFormat) {
		return "png";
	}

	// Default to WebP
	return "webp";
}

function getContentType(format: OutputFormat): string {
	const types: Record<OutputFormat, string> = {
		webp: "image/webp",
		jpeg: "image/jpeg",
		png: "image/png",
	};
	return types[format] || "image/webp";
}

/**
 * Extract bucket name and region from CloudFront origin domain
 *
 * Supports regional endpoints: bucket-name.s3.region.amazonaws.com
 * The CDK stack configures the origin to use this format.
 *
 * @throws Error if bucket info cannot be extracted from the origin domain
 */
function extractBucketInfo(request: CloudFrontRequest): {
	bucketName: string;
	bucketRegion: string;
} {
	const originDomain = request.origin?.s3?.domainName || "";

	if (!originDomain) {
		throw new Error(
			"Unable to extract bucket info: origin domain is missing. " +
				"Expected format: bucket-name.s3.region.amazonaws.com",
		);
	}

	// Match regional endpoint: bucket-name.s3.region.amazonaws.com
	// The CDK stack sets the origin domain to this format
	const regionalMatch = /^([^.]+)\.s3\.([^.]+)\.amazonaws\.com$/.exec(
		originDomain,
	);

	if (regionalMatch) {
		return {
			bucketName: regionalMatch[1],
			bucketRegion: regionalMatch[2],
		};
	}

	// If regex doesn't match, throw an error instead of silently using wrong values
	throw new Error(
		`Unable to extract bucket info from origin domain: "${originDomain}". ` +
			`Expected format: bucket-name.s3.region.amazonaws.com. ` +
			`This indicates a misconfiguration in the CloudFront distribution.`,
	);
}

/**
 * Fetch image from S3
 */
async function fetchImageFromS3(
	bucketName: string,
	key: string,
	region: string,
): Promise<Buffer> {
	console.log(
		JSON.stringify({
			event: "fetching_from_s3",
			bucketName,
			key,
			region,
		}),
	);

	const client = new S3Client({ region });
	const command = new GetObjectCommand({
		Bucket: bucketName,
		Key: key,
	});

	try {
		const response = await client.send(command);

		if (!response.Body) {
			throw new Error("Empty response body from S3");
		}

		// Convert stream to buffer
		// AWS SDK v3 returns a stream that we need to convert to Buffer
		const chunks: Uint8Array[] = [];

		// Use the stream as an async iterable (works in Node.js Lambda environment)
		const stream = response.Body as any;
		for await (const chunk of stream) {
			chunks.push(chunk);
		}

		const buffer = Buffer.concat(chunks);
		console.log(
			JSON.stringify({
				event: "s3_fetch_success",
				bucketName,
				key,
				size: buffer.length,
			}),
		);
		return buffer;
	} catch (error) {
		const errorMessage = error instanceof Error ? error.message : String(error);
		console.error(
			JSON.stringify({
				event: "s3_fetch_error",
				bucketName,
				key,
				region,
				error: errorMessage,
				stack: error instanceof Error ? error.stack : undefined,
			}),
		);
		throw error;
	}
}

export const handler = async (
	event: CloudFrontRequestEvent,
): Promise<CloudFrontRequestResult> => {
	const request = event.Records[0].cf.request;

	// Log entry for debugging
	console.log(
		JSON.stringify({
			event: "lambda_invoked",
			uri: request.uri,
			querystring: request.querystring,
			method: request.method,
		}),
	);

	// Only process GET requests
	if (request.method !== "GET") {
		console.log(`Skipping: method is ${request.method}, not GET`);
		return request;
	}

	// Only process image files
	const imageMatch = /\.(jpg|jpeg|png|webp)$/i.exec(request.uri);
	if (!imageMatch) {
		console.log(`Skipping: URI ${request.uri} does not match image pattern`);
		return request;
	}

	// Parse query params
	const params = new URLSearchParams(request.querystring);
	const width = getNearestWidth(Number.parseInt(params.get("w") || "", 10));
	const quality = clampQuality(params.get("q"));

	// Get Accept header for format negotiation
	const acceptHeader = request.headers.accept?.[0]?.value ?? "";
	const format = getOutputFormat(params.get("f"), acceptHeader, request.uri);

	// No resize needed if no width specified
	if (!width) {
		console.log(
			`Skipping: no width specified (querystring: ${request.querystring}, parsed width: ${params.get("w")})`,
		);
		return request;
	}

	console.log(
		JSON.stringify({
			event: "processing_image",
			uri: request.uri,
			width,
			quality,
			format,
		}),
	);

	try {
		// Extract bucket info from request
		const { bucketName, bucketRegion } = extractBucketInfo(request);

		// Remove leading slash from URI to get S3 key
		const s3Key = request.uri.startsWith("/")
			? request.uri.slice(1)
			: request.uri;

		// Fetch image from S3
		const imageBuffer = await fetchImageFromS3(bucketName, s3Key, bucketRegion);

		// Resize image
		let image = sharp(imageBuffer).resize(width, null, {
			fit: "inside",
			withoutEnlargement: true,
		});

		// Convert to requested format
		switch (format) {
			case "webp":
				image = image.webp({ quality, effort: 4 });
				break;
			case "jpeg":
				image = image.jpeg({ quality, mozjpeg: true });
				break;
			case "png":
				image = image.png({ compressionLevel: 9 });
				break;
			default:
				image = image.webp({ quality, effort: 4 });
		}

		const outputBuffer = await image.toBuffer();

		// Log optimization stats
		console.log(
			JSON.stringify({
				uri: request.uri,
				originalSize: imageBuffer.length,
				optimizedSize: outputBuffer.length,
				reduction: `${Math.round((1 - outputBuffer.length / imageBuffer.length) * 100)}%`,
				width,
				format,
				quality,
			}),
		);

		// Return optimized image as a CloudFront response
		// For ORIGIN_REQUEST, we need to return a response object that CloudFront will serve
		return {
			status: "200",
			statusDescription: "OK",
			headers: {
				"content-type": [{ value: getContentType(format) }],
				"cache-control": [{ value: "public, max-age=31536000, immutable" }],
				vary: [{ value: "Accept" }],
				"x-optimized": [{ value: "true" }],
			},
			body: outputBuffer.toString("base64"),
			bodyEncoding: "base64",
		};
	} catch (error) {
		const errorMessage = error instanceof Error ? error.message : String(error);
		console.error(
			JSON.stringify({
				event: "error",
				uri: request.uri,
				message: errorMessage,
				stack: error instanceof Error ? error.stack : undefined,
			}),
		);
		// Return original request to fetch from S3 as fallback
		return request;
	}
};
