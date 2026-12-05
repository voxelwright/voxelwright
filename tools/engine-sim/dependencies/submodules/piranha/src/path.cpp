#include "../include/path.h"

#include <system_error>

piranha::Path::Path(const std::string &path) : m_path(path) {}

piranha::Path::Path(const char *path) : m_path(path) {}

piranha::Path::Path(const std::filesystem::path &path) : m_path(path) {}

std::string piranha::Path::toString() const {
    return m_path.string();
}

void piranha::Path::setPath(const std::string &path) {
    m_path = path;
}

bool piranha::Path::operator==(const Path &path) const {
    // Boost threw when either side did not exist; compare the normalised text instead.
    std::error_code ec;
    if (std::filesystem::exists(m_path, ec) && std::filesystem::exists(path.m_path, ec)) {
        return std::filesystem::equivalent(m_path, path.m_path, ec);
    }
    return m_path.lexically_normal() == path.m_path.lexically_normal();
}

piranha::Path piranha::Path::append(const Path &path) const {
    return Path(m_path / path.m_path);
}

void piranha::Path::getParentPath(Path *path) const {
    path->m_path = m_path.parent_path();
}

std::string piranha::Path::getExtension() const {
    return m_path.extension().string();
}

std::string piranha::Path::getStem() const {
    return m_path.stem().string();
}

bool piranha::Path::isAbsolute() const {
    return m_path.is_absolute();
}

bool piranha::Path::exists() const {
    std::error_code ec;
    return std::filesystem::exists(m_path, ec);
}
