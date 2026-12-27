#include "CodexEnrollmentResponses.h"
#include "CodexEnrollmentBroker.h"
#include <stdlib.h>
#include <string.h>

static bool append_varint(uint8_t *encoded,size_t capacity,size_t *offset,uint64_t value) {
    do { if (*offset>=capacity) return false; uint8_t byte=(uint8_t)(value&0x7f);
        value>>=7; encoded[(*offset)++]=value?(uint8_t)(byte|0x80):byte; } while (value);
    return true;
}
bool spaces_codex_build_cancel_response(uint64_t generation,const char *ref,void **body,size_t *length) {
    uint8_t encoded[160]; size_t offset=0; encoded[offset++]=0x08;
    if (!generation||!append_varint(encoded,sizeof(encoded),&offset,generation)) return false;
    if (ref) { size_t size=strlen(ref); encoded[offset++]=0x12;
        if (!size||size>SPACES_CODEX_ENROLLMENT_MAX_REF
            ||!append_varint(encoded,sizeof(encoded),&offset,size)) return false;
        memcpy(encoded+offset,ref,size); offset+=size; }
    encoded[offset++]=0x18; encoded[offset++]=1; *body=malloc(offset);
    if (!*body) return false; memcpy(*body,encoded,offset); *length=offset; return true;
}
bool spaces_codex_build_cancel_terminal(uint64_t generation,const char *ref,void **body,size_t *length) {
    uint8_t encoded[160]; size_t offset=0,size=ref?strlen(ref):0;
    if (!generation||!size||size>SPACES_CODEX_ENROLLMENT_MAX_REF) return false;
    encoded[offset++]=0x08; if (!append_varint(encoded,sizeof(encoded),&offset,generation)) return false;
    encoded[offset++]=0x12; if (!append_varint(encoded,sizeof(encoded),&offset,size)) return false;
    memcpy(encoded+offset,ref,size); offset+=size; encoded[offset++]=0x18; encoded[offset++]=5;
    encoded[offset++]=0x30; encoded[offset++]=1; *body=malloc(offset);
    if (!*body) return false; memcpy(*body,encoded,offset); *length=offset; return true;
}
