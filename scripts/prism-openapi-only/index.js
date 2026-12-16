/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

// Prism imports its Postman converter even for OpenAPI documents. Reject a collection
// at the converter boundary instead of installing the SDK and its legacy Faker runtime.
exports.Collection = class Collection {
   constructor() {
      throw new Error('The qqq mock accepts OpenAPI documents only. Postman collections are disabled.')
   }
}
