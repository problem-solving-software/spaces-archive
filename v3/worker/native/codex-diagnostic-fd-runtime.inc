static bool spaces_spawn_validate_diagnostic_fd(int descriptor) {
    struct stat facts;
    int flags = descriptor >= 0 ? fcntl(descriptor, F_GETFD) : -1;
    if (flags < 0 || (flags & FD_CLOEXEC) == 0 || fstat(descriptor, &facts) != 0) return false;
    return S_ISREG(facts.st_mode) && facts.st_uid == geteuid() && facts.st_nlink == 1
        && (facts.st_mode & 07777) == 0600;
}
