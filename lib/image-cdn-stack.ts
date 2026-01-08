import * as cdk from "aws-cdk-lib";
import * as cloudfront from "aws-cdk-lib/aws-cloudfront";
import * as origins from "aws-cdk-lib/aws-cloudfront-origins";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as s3 from "aws-cdk-lib/aws-s3";
import type { Construct } from "constructs";
import * as path from "node:path";

export interface ImageCdnStackProps extends cdk.StackProps {
	/**
	 * Name of existing S3 bucket containing images
	 */
	readonly imageBucketName: string;

	/**
	 * Region where the S3 bucket is located
	 */
	readonly imageBucketRegion: string;

	/**
	 * Optional: Custom domain for CloudFront (requires certificate)
	 */
	readonly customDomain?: string;
}

export class ImageCdnStack extends cdk.Stack {
	/**
	 * The CloudFront distribution domain name
	 */
	public readonly distributionDomain: string;

	/**
	 * The CloudFront distribution ID
	 */
	public readonly distributionId: string;

	constructor(scope: Construct, id: string, props: ImageCdnStackProps) {
		super(scope, id, props);

		// Reference existing S3 bucket with its region
		const imageBucket = s3.Bucket.fromBucketAttributes(this, "ImageBucket", {
			bucketName: props.imageBucketName,
			region: props.imageBucketRegion,
		});

		// Lambda@Edge function for image resizing
		const imageResizeFunction = new cloudfront.experimental.EdgeFunction(
			this,
			"ImageResizeFunction",
			{
				runtime: lambda.Runtime.NODEJS_20_X,
				handler: "index.handler",
				code: lambda.Code.fromAsset(
					path.join(__dirname, "../lambda/image-resize/dist"),
				),
				memorySize: 512,
				timeout: cdk.Duration.seconds(10),
				description: "Resizes and optimizes images on-the-fly",
			},
		);

		// Grant S3 read permissions to Lambda function
		imageBucket.grantRead(imageResizeFunction);

		// CloudFront Origin Access Control
		const oac = new cloudfront.S3OriginAccessControl(this, "ImageOAC", {
			originAccessControlName: `${id}-oac`,
			signing: cloudfront.Signing.SIGV4_ALWAYS,
		});

		// Create S3 origin with OAC
		const s3Origin = origins.S3BucketOrigin.withOriginAccessControl(
			imageBucket,
			{
				originAccessControl: oac,
			},
		);

		// Response headers policy
		const responseHeadersPolicy = new cloudfront.ResponseHeadersPolicy(
			this,
			"SecurityHeaders",
			{
				responseHeadersPolicyName: `${id}-security-headers`,
				securityHeadersBehavior: {
					contentTypeOptions: { override: true },
					frameOptions: {
						frameOption: cloudfront.HeadersFrameOption.DENY,
						override: true,
					},
					referrerPolicy: {
						referrerPolicy:
							cloudfront.HeadersReferrerPolicy.STRICT_ORIGIN_WHEN_CROSS_ORIGIN,
						override: true,
					},
				},
			},
		);

		// Cache policy that includes query strings
		const cachePolicy = new cloudfront.CachePolicy(this, "ImageCachePolicy", {
			cachePolicyName: `${id}-cache-policy`,
			defaultTtl: cdk.Duration.days(365),
			maxTtl: cdk.Duration.days(365),
			minTtl: cdk.Duration.days(1),
			queryStringBehavior: cloudfront.CacheQueryStringBehavior.allowList(
				"w",
				"q",
				"f",
			),
			headerBehavior: cloudfront.CacheHeaderBehavior.allowList("Accept"),
			enableAcceptEncodingGzip: true,
			enableAcceptEncodingBrotli: true,
		});

		// CloudFront distribution
		const distribution = new cloudfront.Distribution(
			this,
			"ImageDistribution",
			{
				defaultBehavior: {
					origin: s3Origin,
					viewerProtocolPolicy:
						cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
					cachePolicy: cachePolicy,
					originRequestPolicy: cloudfront.OriginRequestPolicy.CORS_S3_ORIGIN,
					responseHeadersPolicy: responseHeadersPolicy,
					edgeLambdas: [
						{
							functionVersion: imageResizeFunction.currentVersion,
							eventType: cloudfront.LambdaEdgeEventType.ORIGIN_REQUEST,
						},
					],
				},
				priceClass: cloudfront.PriceClass.PRICE_CLASS_100,
				comment: "Image optimization CDN",
			},
		);

		// Store values
		this.distributionDomain = distribution.distributionDomainName;
		this.distributionId = distribution.distributionId;

		// Fix: Override the origin domain name to use the regional endpoint
		// This prevents PermanentRedirect errors when the bucket requires regional endpoint access
		// The S3BucketOrigin.withOriginAccessControl() uses the global endpoint, but some buckets
		// require regional endpoints (e.g., eu-west-2). We override it here.
		const regionalDomainName = `${props.imageBucketName}.s3.${props.imageBucketRegion}.amazonaws.com`;
		const cfnDistribution = distribution.node
			.defaultChild as cloudfront.CfnDistribution;
		// Override the domain name to use the regional endpoint
		cfnDistribution.addPropertyOverride(
			"DistributionConfig.Origins.0.DomainName",
			regionalDomainName,
		);

		// Note: For imported buckets, you need to add the bucket policy manually or use a custom resource
		// The bucket policy should allow CloudFront to access S3 objects
		new cdk.CfnOutput(this, "BucketPolicyStatement", {
			value: JSON.stringify({
				Effect: "Allow",
				Principal: { Service: "cloudfront.amazonaws.com" },
				Action: "s3:GetObject",
				Resource: `arn:aws:s3:::${props.imageBucketName}/*`,
				Condition: {
					StringEquals: {
						"AWS:SourceArn": `arn:aws:cloudfront::${this.account}:distribution/${distribution.distributionId}`,
					},
				},
			}),
			description: "Add this statement to your S3 bucket policy",
		});

		// Outputs
		new cdk.CfnOutput(this, "DistributionDomain", {
			value: distribution.distributionDomainName,
			description: "Add this to your app as CLOUDFRONT_DOMAIN",
			exportName: `${id}-Domain`,
		});

		new cdk.CfnOutput(this, "DistributionId", {
			value: distribution.distributionId,
			description: "CloudFront distribution ID",
			exportName: `${id}-DistributionId`,
		});
	}
}
