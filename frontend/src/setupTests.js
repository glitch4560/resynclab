import { webcrypto } from "crypto";
import { TextDecoder, TextEncoder } from "util";

global.crypto = webcrypto;
global.TextDecoder = TextDecoder;
global.TextEncoder = TextEncoder;
