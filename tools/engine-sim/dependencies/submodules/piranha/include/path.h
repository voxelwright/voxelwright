#ifndef PIRANHA_PATH_H
#define PIRANHA_PATH_H

#include <filesystem>
#include <string>

namespace piranha {

    // Voxelwright: std::filesystem replaces Boost.Filesystem, and the path is
    // held by value (the old heap pointer leaked in getParentPath and was freed
    // before being read on self-assignment).
    class Path {
    protected: Path(const std::filesystem::path &path);
    public:
        Path(const std::string &path);
        Path(const char *path);
        Path(const Path &path) = default;
        Path() = default;
        ~Path() = default;

        std::string toString() const;

        void setPath(const std::string &path);
        bool operator==(const Path &path) const;
        Path append(const Path &path) const;

        void getParentPath(Path *path) const;

        Path &operator =(const Path &b) = default;

        std::string getExtension() const;
        std::string getStem() const;

        bool isAbsolute() const;
        bool exists() const;

    protected:
        std::filesystem::path m_path;
    };

} /* namespace piranha */

#endif /* PIRANHA_PATH_H */
