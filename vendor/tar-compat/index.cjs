'use strict';

const tar = require('tar-v8');

module.exports.create = tar.create;

module.exports.extract = function extract(options) {
  if (options.file) {
    return tar.extract(options);
  }

  // node-gyp passes this result as the destination of its checksum pipeline.
  return async input => {
    const chunks = input[Symbol.asyncIterator]();
    const archive = { [Symbol.asyncIterator]: () => ({ next: () => chunks.next() }) };
    await tar.extract({ ...options, input: archive });

    // tar can finish at the end marker before node-gyp has hashed the full response.
    for await (const chunk of archive) {
      // Reading the remaining chunks lets the upstream checksum transform finish.
    }
  };
};
