#!/usr/bin/env node
import * as cdk from "aws-cdk-lib";
import * as dotenv from "dotenv";
import "source-map-support/register";
import { ImageCdnStack } from "../lib/image-cdn-stack";
dotenv.config();

const app = new cdk.App();

const imageBucketName =
	app.node.tryGetContext("imageBucketName") || process.env.IMAGE_BUCKET_NAME;
const imageBucketRegion =
	app.node.tryGetContext("imageBucketRegion") ||
	process.env.IMAGE_BUCKET_REGION ||
	"us-east-1";

if (!imageBucketName) {
	throw new Error(
		"Missing required config: imageBucketName\n" +
			"Provide via: cdk deploy -c imageBucketName=your-bucket-name\n" +
			"Or set: IMAGE_BUCKET_NAME environment variable",
	);
}

const _stack = new ImageCdnStack(app, "ImageCdn", {
	imageBucketName,
	imageBucketRegion,
	env: {
		account: process.env.CDK_DEFAULT_ACCOUNT,
		region: "us-east-1", // Lambda@Edge requires us-east-1
	},
	description: "Image optimization CDN with CloudFront and Lambda@Edge",
});
